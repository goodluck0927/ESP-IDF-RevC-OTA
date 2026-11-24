# revc-ota Release CLI

Languages: [中文](./README.md) | **English**

`@revc/ota-cli` is the software-side application-OTA release CLI. It generates and validates manifests, uploads candidate releases, moves the active pointer, and queries status. It does not flash devices or build firmware.

Related documents: [Project User Guide](../../docs/project-user-guide.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Project Design](../../docs/project-design.en.md)

## Commands

```text
revc-ota pack
revc-ota publish
revc-ota activate
revc-ota status activation
revc-ota status active
```

| Command | Purpose |
| --- | --- |
| `pack` | Generate and validate a manifest from a real application `app.bin` |
| `publish` | Upload manifest and `app.bin`; store without activation |
| `activate` | Move the active pointer using an explicit `activation_id` and CAS condition |
| `status activation` | Query convergence for one activation request |
| `status active` | Query the active version for a compatibility target |

## Example

Use Node.js 22.20 or newer and run these examples from the repository root in a POSIX shell. Build the application first. Use the same shell for the remaining commands. Set the HTTPS origin and restricted service-token file path for your environment. [C3 build instructions](../../firmware/c3/README.en.md)

```sh
npm ci
revc_origin='https://ota.example.invalid'
revc_token_file='/secure/path/service.token'
revc_image=firmware/c3/build/esp32c3_ota.bin
```

```sh
npm run ota -- pack \
  --image "$revc_image" \
  --release-id rel-example \
  --version 1.2.3 \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --out rel-example.manifest.json
```

`pack --dry-run` and `--out` cannot be combined: dry-run writes nothing and exits with `ARG_INVALID`. Omit `--out` while preflighting (the manifest JSON is still printed) and add it back once you are ready to write the file.

```sh
npm run ota -- publish \
  --manifest rel-example.manifest.json \
  --image "$revc_image" \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

Query the current active for the same compatibility target. Use its version as the baseline. Choose explicit `null` only for `ACTIVE_NOT_FOUND`. The CLI defaults an omitted baseline to `null`, so keep the flag. Record the generated UUID and reuse it to query this attempt.

```sh
npm run ota -- status active \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

Set `revc_baseline` from the query before activating. The UUID assignment creates a new attempt. Run it once.

```sh
revc_baseline='1.2.2'
revc_activation_id=$(node -p 'require("node:crypto").randomUUID()')
printf '%s\n' "$revc_activation_id"
npm run ota -- activate \
  --release-id rel-example \
  --activation-id "$revc_activation_id" \
  --expected-active-version "$revc_baseline" \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

## Status query examples

Both queries are read-only GETs and can be repeated freely:

```sh
npm run ota -- status active \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

This returns the current active `release_id`, `version`, compatibility target, `activation_id`, and activation time. Query it before any activation or rollback and use the returned version as the `--expected-active-version` CAS baseline.

```sh
npm run ota -- status activation \
  --activation-id "$revc_activation_id" \
  --base-url "$revc_origin" \
  --token-file "$revc_token_file"
```

This returns the server-side record for that activation request (status, release, version, `previous_version`, and time). When an activation times out, disconnects, or returns an unparsable response (result unknown), converge by querying the SAME `activation_id`; retrying with a fresh id breaks idempotency and can move the pointer twice. The device attempt ID and the activation ID are separate identifiers: the former appears in device reports, queried from the web OTA page, not from this CLI.

## Rolling the pointer back to a stored image

Firmware generally refuses OTA installs of older versions, so this procedure only repoints the server's active to a stored, verified release so devices that have not upgraded — or that rolled back — fetch it; devices already running a newer version are unaffected. Copy and run each block, substituting the example values:

```sh
# 1. Read the current active; note the returned version as the CAS baseline
npm run ota -- status active \
  --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

Set `revc_rollback_baseline` to the version returned above. Specify a stored and verified release, then record the new UUID.

```sh
revc_rollback_baseline='1.2.3'
revc_rollback_id=$(node -p 'require("node:crypto").randomUUID()')
printf '%s\n' "$revc_rollback_id"
npm run ota -- activate \
  --release-id rel-known-good \
  --activation-id "$revc_rollback_id" \
  --expected-active-version "$revc_rollback_baseline" \
  --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

Use the same UUID to check the rollback record and read the active pointer again.

```sh
npm run ota -- status activation \
  --activation-id "$revc_rollback_id" \
  --base-url "$revc_origin" --token-file "$revc_token_file"

npm run ota -- status active \
  --chip esp32c3 --board-id revc-v1 --partition-layout legacy-c3-4m-v1 \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

Requirements: the older release must still be stored and servable on the server; `--expected-active-version` is the version read in step 1 (explicit `null` only for a confirmed first activation); `--activation-id` must be a brand-new UUID, never one reused from any earlier attempt; the compatibility target must match the original release. A 409 `ACTIVATION_VERSION_CONFLICT` on step 2 means the baseline was stale and this request did not move the pointer — read active again and reassess; if the result is unknown (timeout/disconnect), converge by querying the same id only. Afterwards verify per-device reports and telemetry in the web OTA page by device ID.

## Options and Security Boundary

- `--base-url` must be a plain origin. Production accepts HTTPS only; plain HTTP requires `--dev` and a loopback target.
- The service token is read through `--token-file`; the CLI neither accepts nor prints token text. Restrict token-file permissions.
- `--dry-run` performs local checks and previews only; it sends nothing and writes no manifest. It cannot be combined with `pack --out`.
- The operator creates `--activation-id` and keeps it unchanged. After a timeout, query the same ID and never silently replace it.
- `--expected-active-version` must come from an active query. Only a confirmed first activation may use explicit `null`.
- Successful publishing means stored; successful activation means the pointer moved. Device completion is determined by an `applied` report.

## Tests

```sh
npm run ota:help
npm run ota:typecheck
npm run ota:test
npm run ota:demo
```

The CLI strictly parses flags, rejects unknown options, validates URLs and UUIDs, and redacts service tokens from output.

## License

Copyright (c) 2026 不知名网页. All rights reserved. [Project license](../../LICENSE).
