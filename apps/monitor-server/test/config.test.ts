/**
 * Production config loader tests: strict keys, absolute paths, https
 * public_url, secret hygiene (placeholders/lengths/whitespace), device
 * registry validation, and the two allowed deployment modes (direct TLS
 * with ephemeral test material, or explicit loopback reverse proxy).
 * All credentials here are synthetic test values, never real secrets.
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigError, loadProductionConfig, parseProductionConfig } from '../src/config.ts';
import { generateEphemeralTls, withEphemeralTls } from './ephemeral-tls.ts';

const SERVICE_TOKEN = 'test-service-token-0123456789abcdef';
const DEVICE_TOKEN = 'test-device-token-0123456789abcdef';

function writeConfigFile(dir: string, name: string, config: Record<string, unknown>): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(config), 'utf8');
  return file;
}

function baseDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'revc-cfg-'));
}

function tokenFiles(dir: string): { serviceTokenFile: string; devicesFile: string } {
  const serviceTokenFile = path.join(dir, 'service.token');
  fs.writeFileSync(serviceTokenFile, SERVICE_TOKEN, 'utf8');
  const devicesFile = path.join(dir, 'devices.json');
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      registry: [
        {
          device_id: 'revc-prod-1',
          token: DEVICE_TOKEN,
          chip: 'esp32c3',
          board_id: 'revc-v1',
          partition_layout: 'legacy-c3-4m-v1',
        },
      ],
    }),
    'utf8',
  );
  return { serviceTokenFile, devicesFile };
}

function fullConfig(dir: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { serviceTokenFile, devicesFile } = tokenFiles(dir);
  return {
    db_path: path.join(dir, 'ota.sqlite3'),
    artifact_dir: path.join(dir, 'artifacts'),
    service_token_file: serviceTokenFile,
    devices_file: devicesFile,
    listen_host: '0.0.0.0',
    listen_port: 8443,
    public_url: 'https://ota.example.com/',
    ...overrides,
  };
}

test('TLS material is generated without committed fixtures and generation failures fail closed', () => {
  assert.equal(fs.existsSync(new URL('./fixtures/test-tls.crt', import.meta.url)), false);
  assert.equal(fs.existsSync(new URL('./fixtures/test-tls.key', import.meta.url)), false);
  const failurePrefix = `revc-monitor-tls-fail-${process.pid}-`;
  assert.throws(
    () => generateEphemeralTls({
      temporaryDirectoryPrefix: failurePrefix,
      commandRunner: () => {
        throw new Error('simulated OpenSSL failure');
      },
    }),
    /simulated OpenSSL failure/,
  );
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith(failurePrefix)), []);

  const material = generateEphemeralTls();
  try {
    assert.ok(material.caPath.startsWith(os.tmpdir()));
    assert.match(material.cert.toString('utf8'), /-----BEGIN CERTIFICATE-----/);
    assert.match(material.key.toString('utf8'), /-----BEGIN PRIVATE KEY-----/);
  } finally {
    material.cleanup();
  }
});

test('parseProductionConfig accepts a well-formed config and rejects unknown keys', () => {
  const dir = baseDir();
  try {
    const config = fullConfig(dir);
    const parsed = parseProductionConfig(config, 'config');
    assert.equal(parsed.listen_port, 8443);
    assert.equal(parsed.public_url, 'https://ota.example.com/');
    assert.throws(() => parseProductionConfig({ ...config, oops: 1 }, 'config'), ConfigError);
    const postgresUrlFile = path.resolve('private-postgres.url');
    const postgresConfig = { ...config, db_path: undefined, postgres_url_file: postgresUrlFile };
    const postgres = parseProductionConfig(postgresConfig, 'config');
    assert.equal(postgres.postgres_url_file, postgresUrlFile);
    assert.equal(postgres.db_path, undefined);
    assert.throws(() => parseProductionConfig({ ...config, postgres_url_file: postgresUrlFile }, 'config'), /exactly one/);
    assert.throws(() => parseProductionConfig({ ...postgresConfig, postgres_url_file: 'relative.url' }, 'config'), /absolute/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing required keys and bad types are rejected', () => {
  const dir = baseDir();
  try {
    const config = fullConfig(dir);
    for (const key of ['db_path', 'artifact_dir', 'service_token_file', 'devices_file', 'listen_host', 'listen_port', 'public_url'] as const) {
      assert.throws(() => parseProductionConfig({ ...config, [key]: undefined }, 'config'), ConfigError, key);
    }
    assert.throws(() => parseProductionConfig({ ...config, listen_port: 70000 }, 'config'), ConfigError);
    assert.throws(() => parseProductionConfig({ ...config, listen_port: '8443' }, 'config'), ConfigError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('relative paths are rejected', () => {
  const dir = baseDir();
  try {
    const config = fullConfig(dir, { db_path: 'relative/ota.sqlite3' });
    assert.throws(() => parseProductionConfig(config, 'config'), /absolute/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('http public_url is rejected', () => {
  const dir = baseDir();
  try {
    const file = writeConfigFile(dir, 'cfg.json', fullConfig(dir, { public_url: 'http://ota.example.com/' }));
    assert.throws(() => loadProductionConfig(file), ConfigError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('placeholder service tokens are rejected', async () => {
  const dir = baseDir();
  try {
    await withEphemeralTls(async (material) => {
      const { devicesFile } = tokenFiles(dir);
      // tokenFiles() writes a valid service token; overwrite it afterwards so
      // the loader actually reads the placeholder.
      fs.writeFileSync(path.join(dir, 'service.token'), 'change-me', 'utf8');
      const file = writeConfigFile(dir, 'cfg.json', {
        db_path: path.join(dir, 'ota.sqlite3'),
        artifact_dir: path.join(dir, 'artifacts'),
        service_token_file: path.join(dir, 'service.token'),
        devices_file: devicesFile,
        listen_host: '0.0.0.0',
        listen_port: 8443,
        public_url: 'https://ota.example.com/',
        tls_cert_file: material.certPath,
        tls_key_file: material.keyPath,
      });
      assert.throws(() => loadProductionConfig(file), /placeholder/);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('short device tokens are rejected', async () => {
  const dir = baseDir();
  try {
    await withEphemeralTls(async (material) => {
      const { serviceTokenFile } = tokenFiles(dir);
      const devicesFile = path.join(dir, 'devices.json');
      fs.writeFileSync(
        devicesFile,
        JSON.stringify({ registry: [{ device_id: 'd1', token: 'short', chip: 'esp32c3', board_id: 'revc-v1', partition_layout: 'legacy-c3-4m-v1' }] }),
        'utf8',
      );
      const file = writeConfigFile(dir, 'cfg.json', {
        db_path: path.join(dir, 'ota.sqlite3'),
        artifact_dir: path.join(dir, 'artifacts'),
        service_token_file: serviceTokenFile,
        devices_file: devicesFile,
        listen_host: '0.0.0.0',
        listen_port: 8443,
        public_url: 'https://ota.example.com/',
        tls_cert_file: material.certPath,
        tls_key_file: material.keyPath,
      });
      assert.throws(() => loadProductionConfig(file), /at least 24/);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('device registry must not duplicate device_id, tokens, or reuse the service token', () => {
  const dir = baseDir();
  try {
    const { serviceTokenFile } = tokenFiles(dir);
    const devicesFile = path.join(dir, 'devices.json');
    // fullConfig() rewrites the shared devices.json fixture, so the custom
    // registries below must be written after the config file exists.
    const file = writeConfigFile(dir, 'cfg.json', fullConfig(dir, { devices_file: devicesFile }));
    fs.writeFileSync(
      devicesFile,
      JSON.stringify({
        registry: [
          { device_id: 'd1', token: DEVICE_TOKEN, chip: 'esp32c3', board_id: 'revc-v1', partition_layout: 'legacy-c3-4m-v1' },
          { device_id: 'd1', token: 'z'.repeat(30), chip: 'esp32c3', board_id: 'revc-v1', partition_layout: 'legacy-c3-4m-v1' },
        ],
      }),
      'utf8',
    );
    assert.throws(() => loadProductionConfig(file), /duplicate device_id/);

    fs.writeFileSync(
      devicesFile,
      JSON.stringify({
        registry: [
          { device_id: 'd1', token: SERVICE_TOKEN, chip: 'esp32c3', board_id: 'revc-v1', partition_layout: 'legacy-c3-4m-v1' },
        ],
      }),
      'utf8',
    );
    assert.throws(() => loadProductionConfig(file), /differ from the service token/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('direct TLS mode loads a valid ephemeral cert/key pair', async () => {
  const dir = baseDir();
  try {
    await withEphemeralTls(async (material) => {
      const file = writeConfigFile(
        dir,
        'cfg.json',
        fullConfig(dir, { tls_cert_file: material.certPath, tls_key_file: material.keyPath }),
      );
      const loaded = loadProductionConfig(file);
      assert.equal(loaded.mode, 'direct-tls');
      assert.equal(loaded.tls?.cert.length, material.cert.length);
      assert.equal(loaded.devices.length, 1);
      assert.equal(loaded.devices[0]?.device_id, 'revc-prod-1');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an invalid TLS pair is rejected with a helpful error', async () => {
  const dir = baseDir();
  try {
    await withEphemeralTls(async (material) => {
      const keyFile = path.join(dir, 'invalid.key');
      fs.writeFileSync(keyFile, Buffer.from('not a key', 'utf8'));
      const file = writeConfigFile(
        dir,
        'cfg.json',
        fullConfig(dir, { tls_cert_file: material.certPath, tls_key_file: keyFile }),
      );
      assert.throws(() => loadProductionConfig(file), /TLS/);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loopback reverse proxy mode requires the explicit flag and a loopback host', () => {
  const dir = baseDir();
  try {
    // No TLS and no explicit flag: rejected even on a loopback listen host.
    const cfg1 = writeConfigFile(dir, 'cfg.json', fullConfig(dir, { listen_host: '127.0.0.1' }));
    assert.throws(() => loadProductionConfig(cfg1), ConfigError);

    const cfg2 = writeConfigFile(dir, 'cfg2.json', fullConfig(dir, { listen_host: '127.0.0.1', allow_loopback_reverse_proxy: true }));
    const loaded = loadProductionConfig(cfg2);
    assert.equal(loaded.mode, 'loopback-reverse-proxy');
    assert.equal(loaded.tls, null);

    const cfg3 = writeConfigFile(dir, 'cfg3.json', fullConfig(dir, { listen_host: '0.0.0.0', allow_loopback_reverse_proxy: true }));
    assert.throws(() => loadProductionConfig(cfg3), /loopback/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cert without key (or vice versa) is rejected', async () => {
  const dir = baseDir();
  try {
    await withEphemeralTls(async (material) => {
      const file = writeConfigFile(dir, 'cfg.json', fullConfig(dir, { tls_cert_file: material.certPath }));
      assert.throws(() => loadProductionConfig(file), /together/);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
