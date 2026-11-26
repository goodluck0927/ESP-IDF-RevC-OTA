import type { GatewayMqttTransport } from './gateway-mqtt-session.ts';

const PACKET_LIMIT = 32 * 1024;
const TIMEOUT_MS = 3000;

interface WirePacket {
  qos: number;
  topic: string;
  payload: Buffer;
  retain: boolean;
}

interface MqttJsClient {
  once(event: 'connect' | 'close', listener: () => void): unknown;
  on(event: 'error', listener: () => void): unknown;
  handleMessage(packet: WirePacket, done: (error?: Error) => void): void;
  subscribeAsync(topic: string, options: { qos: 1; rap: true; rh: 0 }): Promise<readonly { topic: string; qos: number }[]>;
  publishAsync(topic: string, payload: Buffer, options: { qos: 1; retain: false }): Promise<unknown>;
  end(force: true): unknown;
}

interface MqttJsOptions {
  protocolVersion: 5;
  clientId: string;
  rejectUnauthorized: true;
  ca: Buffer;
  cert?: Buffer;
  key?: Buffer;
  username?: string;
  password?: string;
  clean: false;
  reconnectPeriod: 0;
  resubscribe: false;
  queueQoSZero: false;
  connectTimeout: number;
  keepalive: 15;
  properties: { sessionExpiryInterval: number; receiveMaximum: 1; maximumPacketSize: number };
}

export type MqttJsConnect = (url: string, options: MqttJsOptions) => MqttJsClient;

export interface GatewayMqttJsOptions {
  readonly url: string;
  readonly clientId: string;
  readonly ca: Buffer;
  readonly clientTls?: { readonly cert: Buffer; readonly key: Buffer };
  readonly auth?: { readonly username: string; readonly password: string };
  /** Exact status and telemetry routes derived from the trusted registry. */
  readonly inboundTopics: readonly string[];
}

interface Connection {
  client: MqttJsClient;
  ready: boolean;
  cancel?: () => void;
}

function isExactTopic(topic: string): boolean {
  return topic.length > 0 && !/[+#\u0000]/.test(topic);
}

/** Keep the optional MQTT.js factory outside the OTA-only startup path. */
export function createGatewayMqttJsTransport(config: GatewayMqttJsOptions, connectMqttJs: MqttJsConnect): GatewayMqttTransport {
  const url = new URL(config.url);
  if (url.protocol !== 'mqtts:' || url.hostname === '' || url.username || url.password ||
      url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new TypeError('MQTT transport requires an mqtts endpoint without embedded credentials');
  }
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(config.clientId) || config.ca.length === 0) {
    throw new TypeError('MQTT transport requires a stable client ID and CA');
  }
  const topics = new Set(config.inboundTopics);
  if (topics.size === 0 || topics.size !== config.inboundTopics.length || [...topics].some(topic => !isExactTopic(topic))) {
    throw new TypeError('MQTT transport requires unique exact inbound topics');
  }
  const clientId = config.clientId;
  const options: MqttJsOptions = {
    protocolVersion: 5,
    clientId,
    rejectUnauthorized: true,
    ca: Buffer.from(config.ca),
    ...(config.clientTls ? { cert: Buffer.from(config.clientTls.cert), key: Buffer.from(config.clientTls.key) } : {}),
    ...(config.auth ? { username: config.auth.username, password: config.auth.password } : {}),
    clean: false,
    reconnectPeriod: 0,
    resubscribe: false,
    queueQoSZero: false,
    connectTimeout: TIMEOUT_MS,
    keepalive: 15,
    properties: { sessionExpiryInterval: 3600, receiveMaximum: 1, maximumPacketSize: PACKET_LIMIT },
  };
  let current: Connection | undefined;
  let delivery: Parameters<GatewayMqttTransport['onDelivery']>[0] = null;
  let wireLost: (() => void) | null = null;

  function retire(connection: Connection, notify: boolean): void {
    if (current !== connection) return;
    current = undefined;
    connection.cancel?.();
    try {
      connection.client.end(true);
    } catch {
      // Current-connection guards make late callbacks inert.
    }
    if (notify && connection.ready) wireLost?.();
  }

  function connect(): Promise<void> {
    if (current) retire(current, false);
    return new Promise<void>((resolve, reject) => {
      let client: MqttJsClient;
      try {
        client = connectMqttJs(url.href, { ...options, properties: { ...options.properties } });
      } catch {
        reject(new Error('MQTT connection failed'));
        return;
      }
      const connection: Connection = { client, ready: false };
      current = connection;
      const onLost = () => retire(connection, true);
      const timer = setTimeout(onLost, TIMEOUT_MS);
      connection.cancel = () => {
        clearTimeout(timer);
        reject(new Error('MQTT connection failed'));
      };
      client.on('error', onLost);
      client.once('close', onLost);
      client.once('connect', () => {
        if (current !== connection) return;
        clearTimeout(timer);
        delete connection.cancel;
        connection.ready = true;
        resolve();
      });
      client.handleMessage = (packet, done) => {
        const receivedAtMs = Date.now();
        // The session's CONNACK continuation opens history ingestion before
        // MQTT.js delivers packets queued by a resumed persistent session.
        queueMicrotask(() => { void processPacket(connection, packet, receivedAtMs, done); });
      };
    });
  }

  async function processPacket(connection: Connection, packet: WirePacket, receivedAtMs: number, done: (error?: Error) => void): Promise<void> {
    function retry(): void {
      try {
        done(new Error('MQTT delivery not confirmed'));
      } finally {
        retire(connection, true);
      }
    }
    if (current !== connection || !connection.ready) {
      retry();
      return;
    }
    if (packet.qos === 0 || !topics.has(packet.topic)) {
      done();
      return;
    }
    if (packet.qos !== 1 || delivery === null) {
      retry();
      return;
    }
    let acknowledged = false;
    try {
      await delivery({
        topic: packet.topic,
        payload: packet.payload,
        retained: packet.retain,
        receivedAtMs,
        ack() { acknowledged = true; },
      });
    } catch {
      retry();
      return;
    }
    // MQTT.js sends PUBACK only after handleMessage completes successfully.
    if (acknowledged && current === connection) done();
    else retry();
  }

  function operate(work: (client: MqttJsClient) => Promise<unknown>): Promise<void> {
    const connection = current;
    if (!connection?.ready || connection.cancel !== undefined) {
      return Promise.reject(new Error('MQTT transport unavailable or busy'));
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => retire(connection, true), TIMEOUT_MS);
      connection.cancel = () => {
        clearTimeout(timer);
        reject(new Error('MQTT operation interrupted'));
      };
      const finish = (error: boolean): void => {
        if (current !== connection) return;
        clearTimeout(timer);
        delete connection.cancel;
        if (error) reject(new Error('MQTT operation rejected'));
        else resolve();
      };
      Promise.resolve().then(async () => {
        if (current === connection) await work(connection.client);
      }).then(() => finish(false), () => finish(true));
    });
  }

  return {
    clientId,
    onDelivery(handler) { delivery = handler; },
    onTransportDisconnected(listener) { wireLost = listener; },
    connect,
    async disconnect() { if (current) retire(current, false); },
    subscribe({ topic, qos }) {
      if (qos !== 1 || !topics.has(topic)) return Promise.reject(new Error('MQTT subscription denied'));
      return operate(async client => {
        const grants = await client.subscribeAsync(topic, { qos: 1, rap: true, rh: 0 });
        if (grants.length !== 1 || grants[0]?.topic !== topic || grants[0].qos !== 1) {
          throw new Error('MQTT subscription not granted at QoS 1');
        }
      });
    },
    publish({ topic, payload, qos, retain }) {
      if (qos !== 1 || retain !== false || !isExactTopic(topic) || payload.byteLength > PACKET_LIMIT) {
        return Promise.reject(new Error('MQTT publication denied'));
      }
      const bytes = Buffer.from(payload);
      return operate(client => client.publishAsync(topic, bytes, { qos: 1, retain: false }));
    },
  };
}
