/**
 * Declaration-consumer check: type-checks a minimal consumer against the
 * BUILT package entry (dist/app.js -> dist/app.d.ts). This is the exact
 * failure mode of unrewritten .ts specifiers in emitted declarations: the
 * consumer cannot resolve './auth.ts' etc. because dist ships only .js/.d.ts.
 * Run via scripts/dts-consumer-check.mjs after `npm run build`.
 */
import { createOtaServer, type CreateOtaServerOptions, type OtaServerDevice } from '../../dist/app.js';

const devices: OtaServerDevice[] = [
  {
    device_id: 'consumer-dev',
    token: 'test-device-token-0123456789abcdef',
    chip: 'esp32c3',
    board_id: 'revc-v1',
    partition_layout: 'legacy-c3-4m-v1',
  },
];

const options: CreateOtaServerOptions = {
  dbPath: 'consumer.sqlite3',
  artifactDir: 'consumer-artifacts',
  serviceToken: 'test-service-token-0123456789abcdef',
  devices,
  serverOptions: {
    https: { cert: Buffer.from('cert'), key: Buffer.from('key') },
  },
};

export async function boot(): ReturnType<typeof createOtaServer> {
  return createOtaServer(options);
}
