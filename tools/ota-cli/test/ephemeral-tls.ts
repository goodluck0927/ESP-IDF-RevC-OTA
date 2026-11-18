import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface EphemeralTlsMaterial {
  readonly caPath: string;
  readonly certPath: string;
  readonly keyPath: string;
  readonly ca: Buffer;
  readonly cert: Buffer;
  readonly key: Buffer;
  cleanup: () => void;
}

type CommandRunner = (args: string[]) => void;

export interface EphemeralTlsOptions {
  readonly commandRunner?: CommandRunner;
  readonly temporaryDirectoryPrefix?: string;
}


function runOpenSsl(args: string[]): void {
  execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

function stderrText(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'stderr' in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (Buffer.isBuffer(stderr)) return stderr.toString('utf8').trim();
    if (typeof stderr === 'string') return stderr.trim();
  }
  return String(error);
}

export function generateEphemeralTls(options: EphemeralTlsOptions = {}): EphemeralTlsMaterial {
  const commandRunner = options.commandRunner ?? runOpenSsl;
  const prefix = options.temporaryDirectoryPrefix ?? 'revc-ota-tls-';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const caPath = path.join(directory, 'ca.pem');
  const caKeyPath = path.join(directory, 'ca.key');
  const certPath = path.join(directory, 'server.pem');
  const keyPath = path.join(directory, 'server.key');
  const csrPath = path.join(directory, 'server.csr');
  const extensionPath = path.join(directory, 'server.ext');
  const requestConfigPath = path.join(directory, 'openssl.cnf');

  const run = (args: string[]): void => {
    try {
      commandRunner(args);
    } catch (error: unknown) {
      throw new Error(`OpenSSL failed while generating ephemeral TLS material: ${stderrText(error)}`, { cause: error });
    }
  };

  try {
    fs.writeFileSync(
      extensionPath,
      'subjectAltName=IP:127.0.0.1,DNS:localhost\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n',
      'utf8',
    );
    fs.writeFileSync(requestConfigPath, '[req]\ndistinguished_name = request_distinguished_name\n[request_distinguished_name]\n', 'utf8');
    run([
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', caKeyPath, '-out', caPath,
      '-config', requestConfigPath,
      '-days', '1', '-subj', '/CN=revc-ota-test-ca',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ]);
    run([
      'req', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', csrPath,
      '-config', requestConfigPath,
      '-subj', '/CN=127.0.0.1',
    ]);
    run([
      'x509', '-req', '-in', csrPath,
      '-CA', caPath, '-CAkey', caKeyPath,
      '-set_serial', `0x${randomBytes(8).toString('hex')}`,
      '-days', '1', '-extfile', extensionPath, '-out', certPath,
    ]);
    run(['verify', '-CAfile', caPath, certPath]);
    fs.rmSync(csrPath, { force: true });
    fs.rmSync(extensionPath, { force: true });
    fs.rmSync(requestConfigPath, { force: true });
    for (const privateKeyPath of [caKeyPath, keyPath]) fs.chmodSync(privateKeyPath, 0o600);
    const material: EphemeralTlsMaterial = {
      caPath,
      certPath,
      keyPath,
      ca: fs.readFileSync(caPath),
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath),
      cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
    };
    return material;
  } catch (error: unknown) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
