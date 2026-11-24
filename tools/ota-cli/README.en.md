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

All values below are placeholders and contain no real address or credential:

```sh
npm run ota -- pack \
  --image build/app.bin \
  --release-id rel-example \
  --version 1.2.3 \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --out rel-example.manifest.json

npm run ota -- publish \
  --manifest rel-example.manifest.json \
  --image build/app.bin \
  --base-url https://<ota-host> \
  --token-file /secure/path/service.token

npm run ota -- activate \
  --release-id rel-example \
  --activation-id <uuid> \
  --expected-active-version 1.2.2 \
  --chip esp32c3 \
  --board-id revc-v1 \
  --partition-layout legacy-c3-4m-v1 \
  --base-url https://<ota-host> \
  --token-file /secure/path/service.token
```

## Options and Security Boundary

- `--base-url` must be a plain origin. Production accepts HTTPS only; plain HTTP requires `--dev` and a loopback target.
- The service token is read through `--token-file`; the CLI neither accepts nor prints token text. Restrict token-file permissions.
- `--dry-run` performs local checks and previews only; it sends nothing and writes no manifest.
- The operator creates `--activation-id` and keeps it unchanged. After a timeout, query the same ID and never silently replace it.
- `--expected-active-version` must come from an active query. Only a confirmed first activation may use explicit `null`.
- Successful publishing means stored; successful activation means the pointer moved. Device completion is determined by an `applied` report.

## Tests

```sh
npm run ota:typecheck
npm run ota:test
npm run ota:demo
```

The CLI strictly parses flags, rejects unknown options, validates URLs and UUIDs, and redacts service tokens from output.

## License

Copyright (c) 2026 不知名网页. All rights reserved. [Project license](../../LICENSE).
