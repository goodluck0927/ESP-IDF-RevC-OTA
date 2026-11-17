import net from 'node:net';
import fs from 'node:fs';

const listenHost = '0.0.0.0';
const listenPort = 8433;
const upstreamHost = '192.168.60.128';
const upstreamPort = 8433;
const logPath = new URL('./57-vm-proxy-o2.log', import.meta.url);

function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  console.log(line.trimEnd());
  fs.appendFileSync(logPath, line);
}

const server = net.createServer((client) => {
  const upstream = net.connect({ host: upstreamHost, port: upstreamPort });
  let closed = false;
  const startedAt = Date.now();
  let clientBytes = 0;
  let upstreamBytes = 0;
  log(`connect client=${client.remoteAddress}`);

  const closePair = () => {
    if (closed) return;
    closed = true;
    client.destroy();
    upstream.destroy();
  };

  client.on('error', closePair);
  upstream.on('error', closePair);
  client.on('close', () => {
    upstream.end();
  });
  upstream.on('close', () => {
    client.end();
  });
  client.on('data', (chunk) => {
    clientBytes += chunk.length;
  });
  upstream.on('data', (chunk) => {
    upstreamBytes += chunk.length;
  });
  client.pipe(upstream);
  upstream.pipe(client);
  client.on('close', () => {
    log(`disconnect client=${client.remoteAddress} client_bytes=${clientBytes} upstream_bytes=${upstreamBytes} duration_ms=${Date.now() - startedAt}`);
  });
});

server.listen(listenPort, listenHost, () => {
  log(`ready ${listenHost}:${listenPort} -> ${upstreamHost}:${upstreamPort}`);
});
