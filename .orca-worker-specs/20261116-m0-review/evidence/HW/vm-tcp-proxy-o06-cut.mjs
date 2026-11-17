import net from 'node:net';
import fs from 'node:fs';

const listenHost = '0.0.0.0';
const listenPort = 8433;
const upstreamHost = '192.168.60.128';
const upstreamPort = 8433;
const cutAfterBytes = 256 * 1024;
const logPath = new URL('./182-o06-cut-proxy.log', import.meta.url);

function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  console.log(line.trimEnd());
  fs.appendFileSync(logPath, line);
}

const server = net.createServer((client) => {
  const upstream = net.connect({ host: upstreamHost, port: upstreamPort });
  let closed = false;
  let cut = false;
  let clientBytes = 0;
  let upstreamBytes = 0;
  const startedAt = Date.now();
  log(`connect client=${client.remoteAddress}`);

  const closePair = () => {
    if (closed) return;
    closed = true;
    client.destroy();
    upstream.destroy();
  };

  client.on('error', closePair);
  upstream.on('error', closePair);
  client.on('close', () => upstream.end());
  upstream.on('close', () => client.end());
  client.on('data', (chunk) => {
    clientBytes += chunk.length;
  });
  upstream.on('data', (chunk) => {
    upstreamBytes += chunk.length;
    if (!cut && upstreamBytes > cutAfterBytes) {
      cut = true;
      log(`cut client=${client.remoteAddress} threshold=${cutAfterBytes} upstream_bytes=${upstreamBytes}`);
      closePair();
    }
  });
  client.pipe(upstream);
  upstream.pipe(client);
  client.on('close', () => {
    log(`disconnect client=${client.remoteAddress} client_bytes=${clientBytes} upstream_bytes=${upstreamBytes} duration_ms=${Date.now() - startedAt} cut=${cut}`);
  });
});

server.listen(listenPort, listenHost, () => {
  log(`ready-cut ${listenHost}:${listenPort} -> ${upstreamHost}:${upstreamPort} threshold=${cutAfterBytes}`);
});
