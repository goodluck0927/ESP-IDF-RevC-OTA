import net from 'node:net';
import fs from 'node:fs';

const listenHost = '0.0.0.0';
const listenPort = 8433;
const upstreamHost = '192.168.60.128';
const upstreamPort = 8433;
const imageResponseThreshold = 1000 * 1000;
const logPath = new URL('./213-o07-offline-proxy.log', import.meta.url);
const clients = new Set();

function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  console.log(line.trimEnd());
  fs.appendFileSync(logPath, line);
}

const server = net.createServer((client) => {
  const upstream = net.connect({ host: upstreamHost, port: upstreamPort });
  let closed = false;
  let upstreamBytes = 0;
  let clientBytes = 0;
  let imageResponseSeen = false;
  let responseComplete = false;
  let offlineScheduled = false;
  const startedAt = Date.now();
  clients.add(client);
  log(`connect client=${client.remoteAddress}`);

  const closePair = () => {
    if (closed) return;
    closed = true;
    clients.delete(client);
    client.destroy();
    upstream.destroy();
  };

  const scheduleOffline = () => {
    if (offlineScheduled || !imageResponseSeen || !responseComplete) return;
    offlineScheduled = true;
    log(`full-image-finish client=${client.remoteAddress} upstream_bytes=${upstreamBytes}`);
    setTimeout(() => {
      log(`offline client=${client.remoteAddress} upstream_bytes=${upstreamBytes}`);
      for (const active of clients) active.destroy();
      clients.clear();
      server.close(() => log('listener-closed'));
    }, 10000).unref();
  };

  client.on('error', closePair);
  upstream.on('error', closePair);
  client.on('close', () => {
    upstream.end();
    clients.delete(client);
  });
  upstream.on('end', () => {
    responseComplete = true;
    scheduleOffline();
  });
  upstream.on('close', () => client.end());
  client.on('data', (chunk) => {
    clientBytes += chunk.length;
  });
  upstream.on('data', (chunk) => {
    upstreamBytes += chunk.length;
    if (upstreamBytes > imageResponseThreshold) imageResponseSeen = true;
    scheduleOffline();
  });
  client.on('close', () => {
    if (imageResponseSeen) responseComplete = true;
    scheduleOffline();
  });
  client.pipe(upstream);
  upstream.pipe(client);
  client.on('close', () => {
    log(`disconnect client=${client.remoteAddress} client_bytes=${clientBytes} upstream_bytes=${upstreamBytes} duration_ms=${Date.now() - startedAt}`);
  });
});

server.listen(listenPort, listenHost, () => {
  log(`ready-offline-after-image ${listenHost}:${listenPort} -> ${upstreamHost}:${upstreamPort} threshold=${imageResponseThreshold}`);
});
