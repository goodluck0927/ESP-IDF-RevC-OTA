# revc-ota Publisher CLI

Languages: [中文](./README.md) | **English**

`@revc/ota-cli` packages, publishes, and activates ESP32-C3 application images and queries server-side active pointers and activation records. See the [C3 firmware guide](../../firmware/c3/README.en.md) for building and serial maintenance.

Related documents: [OTA Upgrade Manual](../../docs/ota-upgrade-manual.en.md) · [Firmware Version History](../../docs/version-changelog.en.md) · [Documentation Index](../../docs/README.md). The 2026-11-27 frontend release contained no firmware and must not replace records made with this tool for publishing, activation, or device acceptance.

## Generate the Manifest and Publish

Use Node.js 22.20 or later. Run the examples from the repository root in the same POSIX shell. Set the version and compatibility target to match the build. Supply the OTA service HTTPS origin and restricted token-file path. Keep the service token in the server-side operations environment.

For an OTA service with a private CA, set `NODE_EXTRA_CA_CERTS` in the shell before starting the CLI. Point it at the approved PEM CA file. The CLI uses Node.js certificate and hostname verification.

```sh
npm ci
revc_origin='https://ota.example.invalid'
revc_token_file='/secure/path/service.token'
revc_image='firmware/c3/build/esp32c3_ota.bin'
revc_target='legacy-c3-4m-v1'
```

```sh
npm run ota -- pack --image "$revc_image" --release-id rel-example --version 1.2.3 \
  --chip esp32c3 --board-id revc-v1 --partition-layout "$revc_target" \
  --out rel-example.manifest.json
npm run ota -- publish --manifest rel-example.manifest.json --image "$revc_image" \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

`pack` checks the ESP image header and app descriptor for chip and version, then computes the size and SHA-256. For preflight only, omit `--out` and add `--dry-run`. A successful `publish` stores the artifact while devices continue to follow the existing active pointer. `--dry-run` checks locally without network requests or a manifest output file. Plain HTTP is allowed only on loopback with `--dev`.

## Query and Activate

Read the current active release for the target first.

```sh
npm run ota -- status active --chip esp32c3 --board-id revc-v1 --partition-layout "$revc_target" \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

Set `revc_baseline` to the returned version as the compare-and-swap (CAS) precondition. Use `null` only if the service explicitly returns `ACTIVE_NOT_FOUND`. Generate one ID when beginning a confirmed new attempt and keep it for queries and recovery.

```sh
revc_release='rel-example'
revc_baseline='1.2.2'
revc_activation_id=$(node -p 'require("node:crypto").randomUUID()')
printf '%s\n' "$revc_activation_id"
npm run ota -- activate --release-id "$revc_release" --activation-id "$revc_activation_id" \
  --expected-active-version "$revc_baseline" --chip esp32c3 --board-id revc-v1 \
  --partition-layout "$revc_target" --base-url "$revc_origin" --token-file "$revc_token_file"
```

Query the activation record, then rerun `status active` above to verify the current pointer.

```sh
npm run ota -- status activation --activation-id "$revc_activation_id" \
  --base-url "$revc_origin" --token-file "$revc_token_file"
```

After a timeout, disconnect, or unparseable response, keep the original ID and query it. Stop submitting activation requests while the result is unknown. If you receive a 409, that request did not move the pointer. Check its activation record and the current active release, and resolve the conflict before deciding whether a new operation is needed. Device reports carry a separate attempt ID. See the [OTA Upgrade Manual](../../docs/ota-upgrade-manual.en.md) for per-device `applied` and telemetry checks.

## Restore the Server Pointer

Reuse the query and activation commands above. Set `revc_release` to the ID of the stored, verified recovery release for the same compatibility target. Query the current version again for `revc_baseline`. Generate a fresh ID for this separate operation. Verify the activation record and active pointer, then check each device as described in the manual. C3 installs only a candidate newer than its running version, so devices already upgraded require a separate recovery plan.

## Local Verification

```sh
npm run ota:help
npm run ota:typecheck
npm run ota:test
npm run ota:demo
```

The tests and demo use isolated local endpoints and synthetic artifacts. See the [CLI implementation](./src/cli.ts) for options.

Pre-operation checks: the image and manifest come from the same build; chip, board, partition layout, embedded version, size, and SHA-256 have been checked; current active and the affected scope are known; a recovery release and on-site takeover plan are ready. Successful publication only stores the artifact, and successful activation only moves the pointer. A device must report `applied` and resume valid telemetry before the upgrade is complete.

When the result is unknown, query the original `activation_id`; do not immediately retry. On a version or ID conflict, reconcile records first. Restoring the server pointer is not an automatic device rollback; devices already running a newer version need the separate recovery process in the manual. Keep only sanitized IDs, statuses, and times—never tokens, real addresses, or raw logs.

Before publishing, follow the [operations checks](../../docs/operations.en.md#acceptance-by-connection) for the OTA connection and prepare a test device. Configure service authorization for the CLI and check device reports separately.

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
