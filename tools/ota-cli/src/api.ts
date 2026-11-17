/**
 * Minimal HTTP client for the OTA publisher API. Zero runtime dependencies
 * beyond @revc/contracts: node:http / node:https / node:fs only.
 *
 * Security rules (M0):
 * - HTTPS with certificate verification is the default. Node verifies TLS
 *   certificates natively; the CLI never sets rejectUnauthorized: false and
 *   has no flag to disable verification.
 * - Plain HTTP is accepted only when the caller passed --dev AND the URL
 *   host is a loopback address (127.0.0.0/8, ::1, localhost).
 * - The service token comes from --token-file or OTA_SERVICE_TOKEN (file
 *   wins). It is sent only in the X-Service-Token header, never in the URL,
 *   never echoed to output or errors.
 * - Credentials embedded in the URL (user:info@) are rejected.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { CliError } from './esp-image.ts';

const REQUEST_TIMEOUT_MS_DEFAULT = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface ClientOptions {
  readonly baseUrl: string;
  readonly tokenFile?: string | undefined;
  readonly tokenEnv?: string | undefined;
  readonly dev: boolean;
  readonly timeoutMs?: number | undefined;
}

export interface OtaApiClient {
  readonly baseUrl: string;
  publishRelease(manifestText: string, imagePath: string): Promise<PublishResponse>;
  activate(releaseId: string, body: ActivationBody): Promise<unknown>;
  getActivation(activationId: string): Promise<unknown>;
  getActive(query: ActiveQuery): Promise<unknown>;
}

export interface PublishResponse {
  readonly releaseId: string;
  readonly body: Record<string, unknown>;
}

export interface ActivationBody {
  readonly activationId: string;
  readonly expectedActiveVersion: string | null;
  readonly compatibilityTarget: {
    readonly chip: string;
    readonly boardId: string;
    readonly partitionLayout: string;
  };
  readonly artifactType: string;
}

export interface ActiveQuery {
  readonly chip: string;
  readonly boardId: string;
  readonly partitionLayout: string;
}

interface ParsedUrl {
  readonly protocol: 'http:' | 'https:';
  readonly host: string;
  readonly port: string;
  readonly path: string;
}

/**
 * Replace every occurrence of the secret with a fixed marker. A hostile or
 * buggy server can reflect the service token back in an error message or in
 * the data payload; the CLI must never print it.
 */
export function redactSecret(text: string, secret: string | undefined): string {
  if (secret === undefined || secret.length < 8) {
    return text;
  }
  return text.split(secret).join('<redacted>');
}

export function readToken(options: ClientOptions): string {
  let raw: string;
  if (options.tokenFile !== undefined) {
    try {
      raw = fs.readFileSync(options.tokenFile, 'utf8');
    } catch (err) {
      throw new CliError(
        'TOKEN_FILE_UNREADABLE',
        `cannot read token file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (options.tokenEnv !== undefined && options.tokenEnv.length > 0) {
    raw = options.tokenEnv;
  } else {
    throw new CliError(
      'TOKEN_MISSING',
      'no service token: pass --token-file <path> or set OTA_SERVICE_TOKEN (token is sent only as X-Service-Token)',
    );
  }
  // Trim a single trailing newline; anything else (surrounding spaces,
  // embedded newlines) is suspicious and rejected rather than guessed.
  const token = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  if (token.length === 0) {
    throw new CliError('TOKEN_EMPTY', 'service token is empty');
  }
  if (token !== token.trim() || /[\r\n]/.test(token)) {
    throw new CliError('TOKEN_INVALID', 'service token contains whitespace/newlines; refusing to send it');
  }
  return token;
}

/**
 * Parse and safety-check the base URL. Rejects URL-embedded credentials.
 * The raw input is NEVER echoed back verbatim: it may contain a password
 * (e.g. https://user:secret@host), so only a redacted form is shown.
 */
export function parseBaseUrl(rawUrl: string, dev: boolean): ParsedUrl {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new CliError('URL_INVALID', 'base URL is not a valid URL (value not echoed: it may contain a password)');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CliError('URL_SCHEME_INVALID', `base URL scheme must be http: or https:, got ${url.protocol}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new CliError('URL_CREDENTIALS', 'base URL must not embed credentials (user:password@); pass the token via --token-file or OTA_SERVICE_TOKEN');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new CliError('URL_INVALID', 'base URL must not contain a query string or fragment');
  }
  const hostRaw = url.hostname.toLowerCase();
  // URL.hostname keeps brackets for IPv6 literals; strip them so both the
  // loopback check and node:http see the same canonical host text.
  const host = hostRaw.startsWith('[') && hostRaw.endsWith(']') ? hostRaw.slice(1, -1) : hostRaw;
  if (url.protocol === 'http:' && !(dev && isLoopbackHost(host))) {
    throw new CliError(
      'URL_INSECURE',
      dev
        ? `plain HTTP is only allowed for loopback IP literals (127.0.0.0/8, ::1) or the exact host "localhost", got "${host}"`
        : 'plain HTTP requires --dev and a loopback URL; HTTPS with certificate verification is the default',
    );
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new CliError('URL_INVALID', `base URL must be an origin only (no path), got path "${url.pathname}"`);
  }
  return {
    protocol: url.protocol as 'http:' | 'https:',
    host,
    port: url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port,
    path: '',
  };
}

/**
 * Strict loopback test (no domain-prefix guessing): the exact host
 * "localhost", the IPv6 loopback literal ::1, or an IPv4 literal inside
 * 127.0.0.0/8. A DNS name like "127.not-loopback.invalid" or "127.example"
 * is NOT loopback even though it starts with "127.".
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '::1') {
    return true;
  }
  // IPv4 literal inside 127.0.0.0/8: four decimal octets, first is 127.
  // Anything else (letters, embedded dots in wrong places, other digits)
  // fails the regex, so domain names and forged prefixes are rejected.
  if (!/^(127\.(0|[1-9]\d{0,1}|1\d{2}|2[0-4]\d|25[0-5])\.(0|[1-9]\d{0,1}|1\d{2}|2[0-4]\d|25[0-5])\.(0|[1-9]\d{0,1}|1\d{2}|2[0-4]\d|25[0-5]))$/.test(h)) {
    return false;
  }
  const first = Number(h.split('.')[0]);
  return first === 127;
}

interface RawResponse {
  readonly statusCode: number;
  readonly bodyText: string;
}

function request(
  parsed: ParsedUrl,
  method: string,
  pathWithQuery: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  timeoutMs: number,
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.host,
        port: Number(parsed.port),
        path: pathWithQuery,
        method,
        headers,
        // Certificates stay verified: `ca`/`rejectUnauthorized` are never
        // overridden anywhere in this CLI.
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy();
            reject(new CliError('RESPONSE_TOO_LARGE', `response exceeds ${MAX_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ statusCode: res.statusCode ?? 0, bodyText: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', (err) => reject(new CliError('RESPONSE_IO', `response read failed: ${err.message}`)));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new CliError('TIMEOUT', `request timed out after ${timeoutMs} ms`));
    });
    req.on('error', (err) => {
      if (err instanceof CliError) {
        reject(err);
      } else {
        reject(new CliError('NETWORK', `request failed: ${err.message}`));
      }
    });
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

interface ErrorBodyShape {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly request_id?: unknown;
}

/**
 * Verify the response matches the monitor-server envelope (design §13.1):
 * success {data, request_id}, error {error:{code,message,details}, request_id}.
 * A body that matches neither shape is a structured CLI failure, never a
 * guessed success.
 */
function parseEnvelope(statusCode: number, bodyText: string): { ok: boolean; data?: unknown; error?: { code: string; message: string; requestId?: string } } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new CliError(
      'RESPONSE_NOT_JSON',
      `server returned HTTP ${statusCode} with a non-JSON body (${bodyText.length} bytes); refusing to guess the result`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliError('RESPONSE_SHAPE_INVALID', `server response is not a JSON object (HTTP ${statusCode})`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['error'] !== undefined && typeof obj['error'] === 'object' && obj['error'] !== null) {
    const errObj = obj['error'] as ErrorBodyShape;
    const code = typeof errObj['code'] === 'string' ? errObj['code'] : 'UNKNOWN';
    const message = typeof errObj['message'] === 'string' ? errObj['message'] : '';
    const requestIdRaw = obj['request_id'];
    const requestId = typeof requestIdRaw === 'string' ? { requestId: requestIdRaw } : {};
    return { ok: false, error: { code, message, ...requestId } };
  }
  if ('data' in obj) {
    return { ok: true, data: obj['data'] };
  }
  throw new CliError(
    'RESPONSE_SHAPE_INVALID',
    `server response does not match the {data|error} envelope (HTTP ${statusCode})`,
  );
}

async function call(
  client: { parsed: ParsedUrl; token: string; timeoutMs: number },
  method: string,
  pathWithQuery: string,
  extraHeaders: Record<string, string>,
  body: Buffer | undefined,
): Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string; requestId?: string }; statusCode: number }> {
  const res = await request(
    client.parsed,
    method,
    pathWithQuery,
    {
      'x-service-token': client.token,
      accept: 'application/json',
      ...extraHeaders,
    },
    body,
    client.timeoutMs,
  );
  const envelope = parseEnvelope(res.statusCode, res.bodyText);
  // The envelope shape alone is not success: the HTTP status must agree.
  // A 5xx body that happens to carry {data:...} is a server failure and a
  // 2xx with an error body is a protocol violation — both fail here.
  if (envelope.ok && !(res.statusCode >= 200 && res.statusCode < 300)) {
    throw new CliError(
      'RESPONSE_STATUS_MISMATCH',
      `server returned a success-shaped body with HTTP ${res.statusCode}; treating it as a failure`,
    );
  }
  if (!envelope.ok && res.statusCode >= 200 && res.statusCode < 300) {
    throw new CliError(
      'RESPONSE_STATUS_MISMATCH',
      `server returned an error-shaped body with HTTP ${res.statusCode} (${envelope.error?.code}); treating it as a failure`,
    );
  }
  return { ...envelope, statusCode: res.statusCode };
}

export function createOtaApiClient(options: ClientOptions): OtaApiClient {
  const parsed = parseBaseUrl(options.baseUrl, options.dev);
  const token = readToken(options);
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS_DEFAULT;
  const client = { parsed, token, timeoutMs };

  function requireOk<T>(result: { ok: boolean; data?: unknown; error?: { code: string; message: string; requestId?: string }; statusCode: number }, what: string): T {
    if (result.ok) {
      return result.data as T;
    }
    const err = result.error;
    throw new CliError(
      `SERVER_${result.statusCode}`,
      redactSecret(
        `${what} failed: HTTP ${result.statusCode} ${err?.code ?? 'UNKNOWN'}${err?.message ? ` — ${err.message}` : ''}${err?.requestId ? ` [request_id=${err.requestId}]` : ''}`,
        client.token,
      ),
    );
  }

  function requireObject(data: unknown, what: string): Record<string, unknown> {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new CliError('RESPONSE_SHAPE_INVALID', `${what}: response data is not a JSON object`);
    }
    return data as Record<string, unknown>;
  }

  function requireStringField(data: Record<string, unknown>, field: string, what: string): string {
    const value = data[field];
    if (typeof value !== 'string' || value.length === 0) {
      throw new CliError('RESPONSE_SHAPE_INVALID', `${what}: response data has no "${field}" string`);
    }
    return value;
  }

  function expect(data: Record<string, unknown>, field: string, expected: string, what: string): void {
    const value = data[field];
    if (value !== expected) {
      throw new CliError(
        'RESPONSE_IDENTITY_MISMATCH',
        `${what}: response "${field}" is ${JSON.stringify(value)} but this request was for ${JSON.stringify(expected)}; refusing to treat the answer as this request's result`,
      );
    }
  }

  return {
    baseUrl: options.baseUrl,

    async publishRelease(manifestText: string, imagePath: string): Promise<PublishResponse> {
      const boundary = `revcotaboundary${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
      // The manifest part is sent as a PLAIN text field (no Content-Type).
      // @fastify/multipart parses a part with Content-Type application/json
      // into an object, and the server requires the field value to be a
      // string ("multipart field 'manifest' must be text"). This matches the
      // server's own multipart helper wire format.
      const manifestPart = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="manifest"\r\n` +
          `\r\n` +
          `${manifestText}\r\n`,
        'utf8',
      );
      const image = fs.readFileSync(imagePath);
      const fileHeader = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="app.bin"\r\n` +
          `Content-Type: application/octet-stream\r\n` +
          `\r\n`,
        'utf8',
      );
      const body = Buffer.concat([manifestPart, fileHeader, image, Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')]);
      const result = await call(
        client,
        'POST',
        '/internal/v1/ota/releases',
        {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(body.length),
        },
        body,
      );
      const data = requireObject(requireOk<unknown>(result, 'publish'), 'publish');
      const releaseId = requireStringField(data, 'release_id', 'publish');
      return { releaseId, body: data };
    },

    async activate(releaseId: string, body: ActivationBody): Promise<unknown> {
      const payload = {
        activation_id: body.activationId,
        expected_active_version: body.expectedActiveVersion,
        compatibility_target: {
          chip: body.compatibilityTarget.chip,
          board_id: body.compatibilityTarget.boardId,
          partition_layout: body.compatibilityTarget.partitionLayout,
        },
        artifact_type: body.artifactType,
      };
      const encoded = Buffer.from(JSON.stringify(payload), 'utf8');
      const result = await call(
        client,
        'POST',
        `/internal/v1/ota/releases/${encodeURIComponent(releaseId)}/activate`,
        { 'content-type': 'application/json', 'content-length': String(encoded.length) },
        encoded,
      );
      const data = requireObject(requireOk<unknown>(result, 'activate'), 'activate');
      // Minimal activation DTO + full identity match with this request.
      const status = data['status'];
      if (status !== 'activated' && status !== 'already_active') {
        throw new CliError('RESPONSE_SHAPE_INVALID', `activate: response "status" must be "activated" or "already_active", got ${JSON.stringify(status)}`);
      }
      expect(data, 'activation_id', body.activationId, 'activate');
      expect(data, 'release_id', releaseId, 'activate');
      expect(data, 'artifact_type', body.artifactType, 'activate');
      expect(data, 'chip', body.compatibilityTarget.chip, 'activate');
      expect(data, 'board_id', body.compatibilityTarget.boardId, 'activate');
      expect(data, 'partition_layout', body.compatibilityTarget.partitionLayout, 'activate');
      return data;
    },

    async getActivation(activationId: string): Promise<unknown> {
      const result = await call(client, 'GET', `/internal/v1/ota/activations/${encodeURIComponent(activationId)}`, {}, undefined);
      const data = requireObject(requireOk<unknown>(result, 'activation query'), 'activation query');
      // A recorded activation result must name the same activation_id.
      expect(data, 'activation_id', activationId, 'activation query');
      return data;
    },

    async getActive(query: ActiveQuery): Promise<unknown> {
      const qs = new URLSearchParams({
        chip: query.chip,
        board_id: query.boardId,
        partition_layout: query.partitionLayout,
        artifact_type: 'application',
      });
      const result = await call(client, 'GET', `/internal/v1/ota/active?${qs.toString()}`, {}, undefined);
      const data = requireObject(requireOk<unknown>(result, 'active query'), 'active query');
      requireStringField(data, 'release_id', 'active query');
      requireStringField(data, 'version', 'active query');
      expect(data, 'chip', query.chip, 'active query');
      expect(data, 'board_id', query.boardId, 'active query');
      expect(data, 'partition_layout', query.partitionLayout, 'active query');
      expect(data, 'artifact_type', 'application', 'active query');
      return data;
    },
  };
}

// isLoopbackHost is exported at its definition (line ~162); re-exporting it
// here a second time is a hard module error under tsx/esbuild and tsc.
export { REQUEST_TIMEOUT_MS_DEFAULT };
