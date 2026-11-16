/**
 * HTTPS construction branch test. Exercises the `serverOptions.https` path of
 * createOtaServer against a real TLS listener using the synthetic self-signed
 * certificate fixture (CN=localhost, TEST-ONLY). Confirms the branch builds a
 * Fastify instance backed by node:https and serves both the health probe and a
 * multipart release import over TLS.
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import https from 'node:https';
import test from 'node:test';
import {
  buildTestServer,
  buildManifest,
  buildMultipartBody,
  makeImage,
  releaseParts,
  serviceHeaders,
} from './helpers.ts';

const TLS_CERT = fs.readFileSync(new URL('./fixtures/test-tls.crt', import.meta.url));
const TLS_KEY = fs.readFileSync(new URL('./fixtures/test-tls.key', import.meta.url));

interface HttpsResult {
  statusCode: number;
  body: string;
  peerCn?: string;
}

function httpsRequest(port: number, path: string, payload?: Buffer, headers: Record<string, string> = {}): Promise<HttpsResult> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: payload === undefined ? 'GET' : 'POST',
        headers,
        rejectUnauthorized: false,
        servername: 'localhost',
      },
      (res) => {
        // Capture the socket at response start: `res.socket` may be nulled by
        // the time 'end' fires once the socket is pooled for keep-alive reuse.
        const sock = res.socket;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const peer = (sock as unknown as { getPeerCertificate?: () => { subject?: { CN?: string } } }).getPeerCertificate?.();
          // The response is fully consumed: destroy the client socket so the
          // pooled keep-alive handle cannot keep the test process alive.
          sock.destroy();
          resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), peerCn: peer?.subject?.CN });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) {
      req.end(payload);
    } else {
      req.end();
    }
  });
}

test('https branch serves the health probe over TLS with the fixture certificate', async () => {
  const ctx = await buildTestServer({ serverOptions: { https: { cert: TLS_CERT, key: TLS_KEY } } });
  try {
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address() as { port: number };
    assert.ok(addr && typeof addr.port === 'number' && addr.port > 0);

    const res = await httpsRequest(addr.port, '/healthz');
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body) as { data: { status: string }; request_id: string };
    assert.equal(body.data.status, 'ok');
    assert.ok(typeof body.request_id === 'string' && body.request_id.length > 0);
    assert.equal(res.peerCn, 'localhost');
  } finally {
    await ctx.close();
  }
});

test('https branch imports a release over TLS', async () => {
  const ctx = await buildTestServer({ serverOptions: { https: { cert: TLS_CERT, key: TLS_KEY } } });
  try {
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address() as { port: number };

    const image = makeImage(4096, { version: '0.1.1' });
    const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
    const { payload, headers } = buildMultipartBody(releaseParts(manifest, image));
    const res = await httpsRequest(addr.port, '/internal/v1/ota/releases', payload, {
      ...serviceHeaders(ctx.serviceToken),
      ...headers,
      'content-length': String(payload.length),
    });
    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body) as { data: { release_id: string; stored: boolean } };
    assert.equal(body.data.release_id, 'c3-app-0.1.1');
    assert.equal(body.data.stored, true);
  } finally {
    await ctx.close();
  }
});
