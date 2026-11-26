import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createGatewayMqttJsTransport, type GatewayMqttJsOptions, type MqttJsConnect } from '../src/gateway-mqttjs-transport.ts';

const topic = 'test/v1/gateways/gw-001/telemetry';
const config: GatewayMqttJsOptions = {
  url: 'mqtts://gateway.example:8883',
  clientId: 'test-client',
  ca: Buffer.from('fixture'),
  inboundTopics: [topic],
};

type Client = ReturnType<MqttJsConnect>;
class FakeClient extends EventEmitter implements Client {
  handleMessage: Client['handleMessage'] = () => {};
  subscribeAsync: Client['subscribeAsync'] = async (requested) => [{ topic: requested, qos: 1 }];
  publishAsync: Client['publishAsync'] = async () => {};
  ended = false;
  end(): void { this.ended = true; }

  receive(qos = 1, retained = false): Promise<Error | undefined> {
    return new Promise(resolve => {
      this.handleMessage({ qos, topic, payload: Buffer.from('synthetic'), retain: retained }, resolve);
    });
  }
}

function setup() {
  const clients: FakeClient[] = [];
  const transport = createGatewayMqttJsTransport(config, (_url, options) => {
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.reconnectPeriod, 0);
    assert.equal(options.clean, false);
    assert.equal(options.properties.receiveMaximum, 1);
    const client = new FakeClient();
    clients.push(client);
    return client;
  });
  const connect = async () => {
    const pending = transport.connect();
    const client = clients.at(-1)!;
    client.emit('connect');
    await pending;
    return client;
  };
  return { transport, connect };
}

test('requires verified MQTT TLS and exact subscriptions', async () => {
  const unused = () => { throw new Error('factory must not be called'); };
  assert.throws(() => createGatewayMqttJsTransport({ ...config, url: 'mqtt://gateway.example' }, unused), /mqtts/);
  assert.throws(() => createGatewayMqttJsTransport({ ...config, inboundTopics: ['test/#'] }, unused), /exact/);
  const { transport, connect } = setup();
  const client = await connect();
  client.subscribeAsync = async (requested, options) => {
    assert.deepEqual(options, { qos: 1, rap: true, rh: 0 });
    return [{ topic: requested, qos: 0 }];
  };
  await assert.rejects(transport.subscribe({ qos: 1, topic }), /rejected/);
  await transport.disconnect();
});

test('hands QoS1 receive metadata to the session and withholds PUBACK on retry', async () => {
  const { transport, connect } = setup();
  let received = 0;
  let losses = 0;
  transport.onTransportDisconnected?.(() => { losses += 1; });
  const client = await connect();
  transport.onDelivery(packet => {
    received += 1;
    assert.equal(packet.retained, true);
    assert.ok(packet.receivedAtMs <= Date.now());
    packet.ack();
  });
  assert.equal(await client.receive(0), undefined);
  assert.equal(received, 0);
  assert.equal(await client.receive(1, true), undefined);
  assert.equal(received, 1);
  transport.onDelivery(() => {});
  assert.match((await client.receive())?.message ?? '', /not confirmed/);
  assert.equal(losses, 1);
  assert.equal(client.ended, true);
});

test('rejects an overlapping send and ignores stale connection callbacks', async () => {
  const { transport, connect } = setup();
  const first = await connect();
  let finish: () => void = () => { throw new Error('expected publish to start'); };
  first.publishAsync = () => new Promise<void>(resolve => { finish = resolve; });
  const message = { qos: 1, retain: false, topic, payload: Buffer.from('synthetic') } as const;
  const pending = transport.publish(message);
  const cancellation = assert.rejects(pending, /interrupted/);
  await assert.rejects(transport.publish(message), /busy/);
  const replacement = await connect();
  await cancellation;
  finish();
  first.emit('close');
  assert.match((await first.receive())?.message ?? '', /not confirmed/);
  assert.equal(replacement.ended, false);
  await transport.publish(message);
  await transport.disconnect();
});

test('waits for asynchronous delivery before allowing PUBACK', async () => {
  const { transport, connect } = setup();
  const client = await connect();
  let finish!: () => void;
  const committed = new Promise<void>((resolve) => { finish = resolve; });
  transport.onDelivery(async (packet) => {
    await committed;
    packet.ack();
  });
  let settled = false;
  const pending = client.receive().then((value) => { settled = true; return value; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  finish();
  assert.equal(await pending, undefined);
  transport.onDelivery(async () => { throw new Error('transaction rolled back'); });
  assert.match((await client.receive())?.message ?? '', /not confirmed/);
  assert.equal(client.ended, true);
});
