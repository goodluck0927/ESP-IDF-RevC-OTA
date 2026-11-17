/**
 * Command dispatch for the revc-ota CLI. Kept separate from bin.ts so tests
 * can call runCli() directly and assert on structured results.
 *
 * Commands:
 *   pack      build + locally validate the release manifest from a real app.bin
 *   publish   upload manifest+app.bin (multipart) to the monitor server
 *   activate  move the active pointer (explicit, caller-provided activation_id)
 *   status    query an activation_id result or the current active release
 *
 * Separation rule: a successful publish means "stored on the server";
 * only `activate` moves the active pointer; only a device `applied`
 * report means the device runs the new version. This CLI never claims a
 * device upgrade happened.
 *
 * Safety defaults: HTTPS with certificate verification unless --dev with a
 * loopback URL; token from --token-file / OTA_SERVICE_TOKEN; --dry-run
 * performs local validation only, no network, no activation; any failure
 * exits non-zero.
 */
import fs from 'node:fs';
import { ContractError, parseApplicationManifest, type ApplicationManifest as ParsedUserManifest } from '@revc/contracts';
import { CliError, sha256Hex, validateAppImageForTarget } from './esp-image.ts';
import { packRelease } from './pack.ts';
import { createOtaApiClient, parseBaseUrl, readToken, redactSecret, type ActivationBody } from './api.ts';
import type { ClientOptions } from './api.ts';

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface GlobalArgs {
  baseUrl?: string | undefined;
  tokenFile?: string | undefined;
  dev: boolean;
  dryRun: boolean;
  timeoutMs: number;
}

const USAGE = `revc-ota — RevC M0 application-OTA publisher CLI (software only; no flashing)

usage: revc-ota <command> [options]

global options:
  --base-url <url>     monitor server origin (default deployment uses HTTPS;
                       plain HTTP is accepted ONLY with --dev and a loopback
                       host)
  --token-file <path>  file containing the X-Service-Token (env:
                       OTA_SERVICE_TOKEN also works; file wins). The token is
                       never written to output or logs and URL credentials are
                       rejected.
  --dev                allow plain HTTP for loopback hosts (development only)
  --dry-run            validate locally and print the plan; no network, no
                       activation
  --timeout-ms <n>     network timeout, default 30000
  --help               show this help

commands:
  pack --image <app.bin> --release-id <id> --version <semver>
       --chip <chip> --board-id <id> --partition-layout <layout>
       [--config-schema-min <n>] [--config-schema-max <n>]
       [--min-bootstrap-version <semver>] [--out <manifest.json>]
      Read the app image, verify the ESP header/app descriptor (chip id and
      descriptor version must match), compute size+SHA-256, build the
      manifest and validate it with the shared contracts. Prints the
      manifest JSON.

  publish --manifest <manifest.json> --image <app.bin>
      Upload manifest + app.bin as the multipart {manifest, file} fields of
      POST /internal/v1/ota/releases. Success means the release is STORED on
      the server — it does NOT mean any device upgraded.

  activate --release-id <id> --activation-id <uuid>
       [--expected-active-version <semver|null>]
       --chip <chip> --board-id <id> --partition-layout <layout>
      Move the active pointer with POST .../activate. activation_id is
      caller-provided and reusable: replaying the identical request returns
      the original result; a DIFFERENT request with the same id is a 409 and
      this CLI never invents a new id. expected_active_version defaults to
      null (first activation); pass the currently active version afterwards.

  status activation --activation-id <uuid>
      GET /internal/v1/ota/activations/<id> — the original recorded result
      (idempotent recovery for lost responses; use the SAME id, never a new
      one).

  status active --chip <chip> --board-id <id> --partition-layout <layout>
      GET /internal/v1/ota/active — the current active release for the
      compatibility target.

examples:
  revc-ota pack --image build/app.bin --release-id rel-1 --version 1.2.3 \\
      --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1
  revc-ota publish --manifest rel-1.json --image build/app.bin \\
      --base-url https://ota.example.com --token-file secrets/svc.token
  revc-ota activate --release-id rel-1 --activation-id <uuid> \\
      --expected-active-version 1.2.2 \\
      --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1
`;

interface Args {
  readonly flags: Map<string, string>;
  readonly positionals: string[];
}

/**
 * Strict argument parsing: every flag must be on the command's whitelist,
 * duplicates are rejected, values that look like another flag are rejected,
 * and --help/-h anywhere returns help with zero network and zero writes.
 * Unknown or misspelled flags (--dryrun instead of --dry-run) are a usage
 * error (exit 2), never silently ignored.
 */
function parseArgs(
  argv: readonly string[],
  allowedFlags: ReadonlySet<string>,
): Args {
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--help' || arg === '-h') {
      throw new HelpRequested();
    }
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (!allowedFlags.has(name)) {
        throw new CliError(
          'ARG_UNKNOWN',
          `unknown flag "--${name}"; check spelling (e.g. --dry-run, not --dryrun) and run with --help for the allowed flags`,
        );
      }
      if (seen.has(name)) {
        throw new CliError('ARG_DUPLICATE', `flag "--${name}" was given more than once`);
      }
      seen.add(name);
      if (eq !== -1) {
        flags.set(name, arg.slice(eq + 1));
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(name, next);
        i++;
      } else {
        flags.set(name, 'true');
      }
    } else if (arg.startsWith('-')) {
      throw new CliError('ARG_UNKNOWN', `unknown option "${arg}"; only long --flags are supported`);
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

/** Internal control-flow marker: --help/-h seen at any position. */
class HelpRequested extends Error {}

function requireFlag(args: Args, name: string, command: string): string {
  const value = args.flags.get(name);
  if (value === undefined || value === 'true' || value.length === 0) {
    throw new CliError('ARG_MISSING', `--${name} is required for ${command}`);
  }
  return value;
}

function optionalFlag(args: Args, name: string): string | undefined {
  const value = args.flags.get(name);
  if (value === undefined || value === 'true') {
    return undefined;
  }
  return value;
}

function printHelp(): CliResult {
  return { exitCode: 0, stdout: USAGE, stderr: '' };
}

function tokenFromEnv(): string | undefined {
  const value = process.env['OTA_SERVICE_TOKEN'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function buildClientOptions(args: Args, g: GlobalArgs): ClientOptions {
  if (g.baseUrl === undefined) {
    throw new CliError('ARG_MISSING', '--base-url is required for network commands');
  }
  return {
    baseUrl: g.baseUrl,
    tokenFile: g.tokenFile,
    tokenEnv: tokenFromEnv(),
    dev: g.dev,
    timeoutMs: g.timeoutMs,
  };
}

/**
 * Redact the service token from any text that will be printed. The token is
 * read here from the raw argv (not from the parsed args) so the same
 * redaction covers parse failures and command results alike; a hostile or
 * buggy server can reflect the token inside an error message or a success
 * data payload, and neither may ever reach stdout/stderr.
 */
function tokenFileFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--') {
      break;
    }
    if (arg === '--token-file') {
      const next = argv[i + 1];
      return typeof next === 'string' && !next.startsWith('--') ? next : undefined;
    }
    if (arg.startsWith('--token-file=')) {
      return arg.slice('--token-file='.length);
    }
  }
  return undefined;
}

function scrubByArgv(argv: readonly string[], text: string): string {
  let secret: string | undefined;
  const tokenFile = tokenFileFromArgv(argv);
  if (tokenFile !== undefined) {
    try {
      secret = readToken({ baseUrl: 'https://redaction.placeholder.invalid', tokenFile, dev: false });
    } catch {
      secret = undefined; // unreadable/invalid token file: fall through to env
    }
  }
  if (secret === undefined) {
    secret = tokenFromEnv();
  }
  return redactSecret(text, secret);
}

function readManifestFile(path: string): string {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch (err) {
    throw new CliError('MANIFEST_UNREADABLE', `cannot read manifest at ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function expectUuid(value: string, what: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
    throw new CliError(
      'UUID_INVALID',
      `${what} must be a canonical lowercase UUID (RFC 9562, version 1-8), got ${JSON.stringify(value)}; reuse the SAME id when retrying an unknown outcome`,
    );
  }
  return value;
}

function cmdPack(args: Args, g: GlobalArgs): CliResult {
  const imagePath = requireFlag(args, 'image', 'pack');
  const packed = packRelease(imagePath, {
    releaseId: requireFlag(args, 'release-id', 'pack'),
    version: requireFlag(args, 'version', 'pack'),
    chip: requireFlag(args, 'chip', 'pack'),
    boardId: requireFlag(args, 'board-id', 'pack'),
    partitionLayout: requireFlag(args, 'partition-layout', 'pack'),
    configSchemaMin: Number(optionalFlag(args, 'config-schema-min') ?? '1'),
    configSchemaMax: Number(optionalFlag(args, 'config-schema-max') ?? '1'),
    minBootstrapVersion: optionalFlag(args, 'min-bootstrap-version') ?? '0.0.0',
  });
  const outPath = optionalFlag(args, 'out');
  let manifestJson = packed.manifestJson;
  if (outPath !== undefined) {
    if (g.dryRun) {
      // dry-run is a PLAN: it must not create or overwrite any file.
      throw new CliError(
        'ARG_INVALID',
        `--dry-run does not write anything; omit --out or remove --dry-run (the manifest JSON is still printed below)`,
      );
    }
    fs.writeFileSync(outPath, `${manifestJson}\n`, 'utf8');
    manifestJson = `# written to ${outPath}\n${manifestJson}`;
  }
  const dryNote = g.dryRun ? '\n(dry-run: nothing was sent to any server, nothing was written)\n' : '\n(next: revc-ota publish to upload, then activate to move the active pointer)\n';
  return {
    exitCode: 0,
    stdout: `${manifestJson}\nimage: ${packed.imagePath}\nsize: ${packed.imageBytes}\nsha256: ${packed.sha256}${dryNote}`,
    stderr: '',
  };
}

/**
 * Validate the user's ORIGINAL manifest file with the shared contract —
 * not a rebuilt one. Every field the server will check is checked here
 * first: schema_version, artifact_type, identities, files[] (exactly one
 * app.bin with canonical URL), size against the slot capacity, and unknown
 * fields (strict). Returns the parsed manifest for cross-checking.
 */
function validateUserManifest(manifestText: string): ParsedUserManifest {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestText);
  } catch (err) {
    throw new CliError('MANIFEST_INVALID_JSON', `manifest is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return parseApplicationManifest(parsedJson);
  } catch (err) {
    if (err instanceof ContractError) {
      throw new CliError(
        'MANIFEST_CONTRACT_INVALID',
        `manifest violates the shared contract: [${err.code}]${err.field === undefined ? '' : ` field ${err.field}`} — ${err.message}`,
      );
    }
    throw err;
  }
}

/**
 * Cross-check the validated manifest against the REAL image bytes on disk:
 * size, full-content SHA-256, and the ESP header/app descriptor (chip id,
 * descriptor version). The same checks run for --dry-run and for the real
 * publish, so a bad pair fails identically in both modes before any
 * network activity.
 */
function crossCheckManifestAgainstImage(manifest: ParsedUserManifest, imagePath: string): { imageBytes: number } {
  const buf = fs.readFileSync(imagePath);
  const file = manifest.files[0];
  if (file === undefined) {
    throw new CliError('MANIFEST_CONTRACT_INVALID', 'manifest files array has no entry (contract violation)');
  }
  if (buf.length !== file.size) {
    throw new CliError(
      'IMAGE_SIZE_MISMATCH',
      `image at ${imagePath} is ${buf.length} bytes but the manifest declares files[0].size = ${file.size}; refusing to upload mismatched bytes`,
    );
  }
  const actual = sha256Hex(buf);
  if (actual !== file.sha256) {
    throw new CliError(
      'IMAGE_HASH_MISMATCH',
      `image at ${imagePath} hashes to ${actual} but the manifest declares files[0].sha256 = ${file.sha256}; refusing to upload mismatched bytes`,
    );
  }
  validateAppImageForTarget(buf, { chip: manifest.chip, version: manifest.version });
  return { imageBytes: buf.length };
}

async function cmdPublish(args: Args, g: GlobalArgs): Promise<CliResult> {
  // URL policy first, then the user's manifest, then the image bytes —
  // identical order and identical checks for dry-run and real publish.
  if (g.baseUrl === undefined) {
    throw new CliError('ARG_MISSING', '--base-url is required for network commands');
  }
  parseBaseUrl(g.baseUrl, g.dev);
  const manifestPath = requireFlag(args, 'manifest', 'publish');
  const imagePath = requireFlag(args, 'image', 'publish');
  let manifestText: string;
  let manifest: ParsedUserManifest;
  let imageBytes: number;
  try {
    manifestText = readManifestFile(manifestPath);
  } catch (err) {
    if (err instanceof CliError && err.code === 'MANIFEST_UNREADABLE') {
      throw new CliError('MANIFEST_UNREADABLE', `cannot read manifest at ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    throw err;
  }
  manifest = validateUserManifest(manifestText);
  try {
    imageBytes = crossCheckManifestAgainstImage(manifest, imagePath).imageBytes;
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
      throw new CliError('IMAGE_UNREADABLE', `cannot read app image at ${imagePath}: ${err.message}`);
    }
    throw err;
  }
  if (g.dryRun) {
    return {
      exitCode: 0,
      stdout: `dry-run: manifest passed shared-contract validation and matches the image bytes (release_id=${manifest.release_id}, ${imageBytes} bytes, sha256=${manifest.files[0]?.sha256}); would POST ${g.baseUrl}/internal/v1/ota/releases (multipart manifest+file). Nothing was sent.\n`,
      stderr: '',
    };
  }
  const client = createOtaApiClient(buildClientOptions(args, g));
  const result = await client.publishRelease(manifestText, imagePath);
  if (result.releaseId !== manifest.release_id) {
    // The server stored a DIFFERENT release than the manifest names: treat
    // as a protocol failure, not success.
    throw new CliError(
      'RESPONSE_IDENTITY_MISMATCH',
      `publish: server acknowledged release_id "${result.releaseId}" but the uploaded manifest names "${manifest.release_id}"`,
    );
  }
  return {
    exitCode: 0,
    stdout: `published (stored, not activated): release_id=${result.releaseId}\n${JSON.stringify(result.body, null, 2)}\n`,
    stderr: '',
  };
}

async function cmdActivate(args: Args, g: GlobalArgs): Promise<CliResult> {
  // URL policy runs FIRST and identically for dry-run and real activate:
  // --dry-run changes the side effects (no POST), never the validation
  // (reject #6: a bad/insecure base-url must fail the same way in both modes).
  if (g.baseUrl === undefined) {
    throw new CliError('ARG_MISSING', '--base-url is required for network commands');
  }
  parseBaseUrl(g.baseUrl, g.dev);
  const releaseId = requireFlag(args, 'release-id', 'activate');
  const activationId = expectUuid(requireFlag(args, 'activation-id', 'activate'), '--activation-id');
  const chip = requireFlag(args, 'chip', 'activate');
  const boardId = requireFlag(args, 'board-id', 'activate');
  const partitionLayout = requireFlag(args, 'partition-layout', 'activate');
  const expectedRaw = optionalFlag(args, 'expected-active-version') ?? 'null';
  const expectedActiveVersion = expectedRaw === 'null' ? null : expectedRaw;

  const body: ActivationBody = {
    activationId,
    expectedActiveVersion,
    compatibilityTarget: { chip, boardId, partitionLayout },
    artifactType: 'application',
  };
  if (g.dryRun) {
    return {
      exitCode: 0,
      stdout: `dry-run: would POST ${g.baseUrl}/internal/v1/ota/releases/${releaseId}/activate with activation_id=${activationId} expected_active_version=${expectedActiveVersion === null ? 'null' : expectedActiveVersion}. Nothing was sent; the pointer was not moved.\n`,
      stderr: '',
    };
  }
  const client = createOtaApiClient(buildClientOptions(args, g));
  let result: unknown;
  try {
    result = await client.activate(releaseId, body);
  } catch (err) {
    const devFlag = g.dev ? ' --dev' : '';
    const tokenFlag = g.tokenFile === undefined ? ' --token-file <path>' : ` --token-file "${g.tokenFile}"`;
    const convergence = `revc-ota status activation --activation-id ${activationId} --base-url "${g.baseUrl}"${devFlag}${tokenFlag}`;
    if (err instanceof CliError && err.code === 'SERVER_409') {
      // CAS conflict or id/content mismatch. The outcome is KNOWN (not
      // activated by this request). Point at the convergence query — never
      // suggest generating a new activation_id.
      return {
        exitCode: 3,
        stdout: '',
        stderr: `activation conflict (HTTP 409): ${err.message}\nThe outcome is known — the pointer was NOT moved by this request.\nTo converge, query the SAME activation_id:\n  ${convergence}\nNever retry with a new activation_id.\n`,
      };
    }
    if (
      err instanceof CliError &&
      (err.code === 'TIMEOUT' ||
        err.code === 'NETWORK' ||
        err.code === 'RESPONSE_IO' ||
        err.code === 'RESPONSE_NOT_JSON' ||
        err.code === 'RESPONSE_SHAPE_INVALID' ||
        err.code === 'RESPONSE_TOO_LARGE' ||
        err.code === 'RESPONSE_STATUS_MISMATCH')
    ) {
      // The request MAY have been processed: the outcome is UNKNOWN. The
      // CLI must not claim success and must not claim failure-to-activate;
      // the ONLY safe convergence is querying the SAME activation_id.
      return {
        exitCode: 4,
        stdout: '',
        stderr: `activation result UNKNOWN after the request was sent: ${err.message}\nThe server may or may not have processed this activation — do NOT resend and do NOT assume it failed.\nQuery the SAME activation_id to converge (idempotent, returns the original result):\n  ${convergence}\nNever retry with a new activation_id.\n`,
      };
    }
    throw err;
  }
  return {
    exitCode: 0,
    stdout: `activated (server accepted; device applied status comes from device reports, not this CLI):\n${JSON.stringify(result, null, 2)}\n`,
    stderr: '',
  };
}

async function cmdStatus(sub: string | undefined, args: Args, g: GlobalArgs): Promise<CliResult> {
  // Same URL policy in every mode; dry-run only removes the (read-only)
  // network call, never the argument checks (reject #6).
  if (g.baseUrl === undefined) {
    throw new CliError('ARG_MISSING', '--base-url is required for network commands');
  }
  parseBaseUrl(g.baseUrl, g.dev);
  // Same validation in every mode; dry-run only removes the (read-only)
  // network call, never the argument checks.
  if (sub === undefined) {
    throw new CliError('ARG_INVALID', 'status requires a subcommand: "activation --activation-id <uuid>" or "active --chip .. --board-id .. --partition-layout .."');
  }
  if (sub === 'activation') {
    const activationId = expectUuid(requireFlag(args, 'activation-id', 'status activation'), '--activation-id');
    if (g.dryRun) {
      return { exitCode: 0, stdout: `dry-run: would GET ${g.baseUrl}/internal/v1/ota/activations/${activationId} (read-only). Nothing was sent.\n`, stderr: '' };
    }
    const client = createOtaApiClient(buildClientOptions(args, g));
    const result = await client.getActivation(activationId);
    return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' };
  }
  // sub === 'active'
  const query = {
    chip: requireFlag(args, 'chip', 'status active'),
    boardId: requireFlag(args, 'board-id', 'status active'),
    partitionLayout: requireFlag(args, 'partition-layout', 'status active'),
  };
  if (g.dryRun) {
    return { exitCode: 0, stdout: `dry-run: would GET ${g.baseUrl}/internal/v1/ota/active?chip=${query.chip}&board_id=${query.boardId}&partition_layout=${query.partitionLayout}&artifact_type=application (read-only). Nothing was sent.\n`, stderr: '' };
  }
  const client = createOtaApiClient(buildClientOptions(args, g));
  const result = await client.getActive(query);
  return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' };
}

function parseGlobal(args: Args): GlobalArgs {
  const timeoutRaw = optionalFlag(args, 'timeout-ms');
  let timeoutMs = 30_000;
  if (timeoutRaw !== undefined) {
    timeoutMs = Number(timeoutRaw);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) {
      throw new CliError('ARG_INVALID', '--timeout-ms must be an integer between 1 and 600000');
    }
  }
  const dev = args.flags.get('dev');
  if (dev !== undefined && dev !== 'true') {
    throw new CliError('ARG_INVALID', '--dev is a boolean flag and takes no value');
  }
  const dryRun = args.flags.get('dry-run');
  if (dryRun !== undefined && dryRun !== 'true') {
    throw new CliError('ARG_INVALID', '--dry-run is a boolean flag and takes no value');
  }
  return {
    baseUrl: optionalFlag(args, 'base-url'),
    tokenFile: optionalFlag(args, 'token-file'),
    dev: dev === 'true',
    dryRun: dryRun === 'true',
    timeoutMs,
  };
}

/** Flags allowed for each command (global flags + command flags). */
const GLOBAL_FLAGS = ['base-url', 'token-file', 'dev', 'dry-run', 'timeout-ms'] as const;
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  pack: ['image', 'release-id', 'version', 'chip', 'board-id', 'partition-layout', 'config-schema-min', 'config-schema-max', 'min-bootstrap-version', 'out'],
  publish: ['manifest', 'image'],
  activate: ['release-id', 'activation-id', 'expected-active-version', 'chip', 'board-id', 'partition-layout'],
  'status activation': ['activation-id'],
  'status active': ['chip', 'board-id', 'partition-layout'],
} as const;

function allowedFlagsFor(command: string, sub?: string): ReadonlySet<string> {
  const key = command === 'status' && sub !== undefined ? `status ${sub}` : command;
  const specific = COMMAND_FLAGS[key] ?? [];
  return new Set<string>([...GLOBAL_FLAGS, ...specific]);
}

async function runCliInner(argv: readonly string[]): Promise<CliResult> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    return printHelp();
  }
  const command = argv[0] as string;
  if (command === 'help') {
    return printHelp();
  }
  if (!['pack', 'publish', 'activate', 'status'].includes(command)) {
    return { exitCode: 2, stdout: '', stderr: `unknown command: ${command}\n\n${USAGE}` };
  }
  try {
    // Which subcommand decides the flag whitelist; "status activation" vs
    // "status active" accept different required flags.
    let sub: string | undefined;
    if (command === 'status') {
      const restPeek = argv.slice(1);
      const firstNonFlag = restPeek.find((a) => !a.startsWith('--'));
      if (firstNonFlag !== undefined) {
        if (firstNonFlag !== 'activation' && firstNonFlag !== 'active') {
          throw new CliError(
            'ARG_INVALID',
            'status requires a subcommand: "activation --activation-id <uuid>" or "active --chip .. --board-id .. --partition-layout .."',
          );
        }
        sub = firstNonFlag;
      }
    }
    const rest = command === 'status' ? argv.slice(1).filter((a) => a !== sub) : argv.slice(1);
    const args = parseArgs(rest, allowedFlagsFor(command, sub));
    const g = parseGlobal(args);
    switch (command) {
      case 'pack':
        return cmdPack(args, g);
      case 'publish':
        return await cmdPublish(args, g);
      case 'activate':
        return await cmdActivate(args, g);
      case 'status':
        return await cmdStatus(sub, args, g);
      default:
        return { exitCode: 2, stdout: '', stderr: `unknown command: ${command}\n\n${USAGE}` };
    }
  } catch (err) {
    if (err instanceof HelpRequested) {
      // --help/-h at ANY position: usage, zero network, zero writes.
      return printHelp();
    }
    if (err instanceof CliError) {
      const code = err.code === 'ARG_UNKNOWN' || err.code === 'ARG_MISSING' || err.code === 'ARG_INVALID' || err.code === 'ARG_DUPLICATE' ? 2 : 1;
      return { exitCode: code, stdout: '', stderr: `error [${err.code}]: ${err.message}\n` };
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    };
  }
}

/**
 * Public entry: run the command, then redact the service token from every
 * byte that would be printed (defense in depth on top of the per-call
 * redaction in api.ts — a reflected token inside a success data payload or
 * an error message must not reach stdout/stderr either way).
 */
export async function runCli(argv: readonly string[]): Promise<CliResult> {
  const result = await runCliInner(argv);
  return {
    exitCode: result.exitCode,
    stdout: scrubByArgv(argv, result.stdout),
    stderr: scrubByArgv(argv, result.stderr),
  };
}

/** Direct-run entry point used by src/bin.ts. */
export async function mainFromArgv(argv: readonly string[]): Promise<number> {
  const result = await runCli(argv);
  if (result.stdout.length > 0) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr.length > 0) {
    process.stderr.write(result.stderr);
  }
  return result.exitCode;
}
