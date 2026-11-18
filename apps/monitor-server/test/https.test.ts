/**
 * HTTPS construction branch test. Exercises the `serverOptions.https` path of
 * createOtaServer against a real TLS listener using an ephemeral localhost
 * certificate. Confirms the branch builds a
 * Fastify instance backed by node:https and serves both the health probe and a
 * multipart release import over TLS with explicit CA trust.
 */
import { strict as assert } from 'node:assert';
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
import { withEphemeralTls, type EphemeralTlsMaterial } from './ephemeral-tls.ts';

interface HttpsResult {
  statusCode: number;
  body: string;
  peerCn?: string;
}

function httpsRequest(
  material: EphemeralTlsMaterial,
  port: number,
  path: string,
  payload?: Buffer,
  headers: Record<string, string> = {},
  servername = 'localhost',
): Promise<HttpsResult> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: payload === undefined ? 'GET' : 'POST',
        headers,
        ca: material.ca,
        servername,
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
    req.on('error', (error: Error) => {
      req.destroy();
      reject(error);
    });
    if (payload !== undefined) {
      req.end(payload);
    } else {
      req.end();
    }
  });
}

test('https branch serves the health probe over TLS with an ephemeral certificate', async () => {
  await withEphemeralTls(async (material) => {
    const ctx = await buildTestServer({ serverOptions: { https: { cert: material.cert, key: material.key } } });
    try {
      await ctx.app.listen({ port: 0, host: '127.0.0.1' });
      const addr = ctx.app.server.address() as { port: number };
      assert.ok(addr && typeof addr.port === 'number' && addr.port > 0);

      const res = await httpsRequest(material, addr.port, '/healthz');
      assert.equal(res.statusCode, 200);
      const body = JSON.parse(res.body) as { data: { status: string }; request_id: string };
      assert.equal(body.data.status, 'ok');
      assert.ok(typeof body.request_id === 'string' && body.request_id.length > 0);
      assert.equal(res.peerCn, 'localhost');
    } finally {
      await ctx.close();
    }
  });
});

test('https rejects a certificate with a mismatching SAN even when its CA is trusted', async () => {
  await withEphemeralTls(async (material) => {
    const server = https.createServer(
      { cert: material.cert, key: material.key },
      (_req, res) => res.end('ok'),
    );
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr !== null && typeof addr === 'object');
      await assert.rejects(
        httpsRequest(material, addr.port, '/healthz', undefined, {}, 'invalid.invalid'),
        /ERR_TLS_CERT_ALTNAME_INVALID|hostname\/IP mismatch/i,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('https branch imports a release over TLS', async () => {
  await withEphemeralTls(async (material) => {
    const ctx = await buildTestServer({ serverOptions: { https: { cert: material.cert, key: material.key } } });
    try {
      await ctx.app.listen({ port: 0, host: '127.0.0.1' });
      const addr = ctx.app.server.address() as { port: number };

      const image = makeImage(4096, { version: '0.1.1' });
      const manifest = buildManifest(image, { release_id: 'c3-app-0.1.1' });
      const { payload, headers } = buildMultipartBody(releaseParts(manifest, image));
      const res = await httpsRequest(material, addr.port, '/internal/v1/ota/releases', payload, {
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
});
