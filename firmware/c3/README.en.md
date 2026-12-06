# ESP32-C3 RevC Firmware

Languages: [中文](./README.md) | **English**

This module contains the RevC ESP32-C3 gateway firmware: Modbus RTU acquisition, MQTT 5 telemetry, device status, USB maintenance RPC, application OTA, configuration storage, and startup rollback confirmation.

Related documents: [Project User Guide](../../docs/project-user-guide.en.md) · [Deployment Guide](../../docs/deployment-guide.en.md) · [Project Design](../../docs/project-design.en.md) · [Documentation Index](../../docs/README.md)

Current acceptance boundary: 0.1.33 completed one real cross-version upgrade with telemetry recovery; 0.1.34 remains local candidate material pending live application. The 2026-11-27 frontend and console-history release changed no firmware and cannot update the device-version conclusion. Real RS485 raw frames, complete five-endpoint field acceptance, and long-term stability remain open.

## First Build

Install and activate **ESP-IDF 6.1** with the ESP32-C3 toolchain. On Windows, use the ESP-IDF PowerShell environment provided by the installer. Prepare an ESP-MQTT source directory compatible with ESP-IDF 6.1 and check for `include/mqtt_client.h` inside it. In that shell, switch to the repository root and replace the placeholder with the component’s absolute path. If your shell exposes only `Invoke-idfpy`, use it in place of `idf.py`.

```powershell
idf.py --version
idf.py -C firmware/c3 set-target esp32c3
idf.py -C firmware/c3 -D "REVC_MQTT_COMPONENT_DIR=C:/path/to/esp-mqtt" build
python -m esptool --chip esp32c3 image-info .\firmware\c3\build\esp32c3_ota.bin
Get-FileHash -Algorithm SHA256 .\firmware\c3\build\esp32c3_ota.bin
```

On Linux, run `. ./export.sh` from the ESP-IDF installation directory, then return to the repository root and run the same `idf.py` commands. `set-target` initializes the target, clears the build directory, and regenerates `sdkconfig`. Preserve any build settings you need before running it on an existing project. For an incremental build on the same target, run `build` directly.

The checked-in `sdkconfig` specifies `0.1.32`, while a configuration generated from `sdkconfig.defaults` specifies `0.1.21`. Both use 4 MiB flash and `partitions.csv` (`legacy-c3-4m-v1`). Before packaging, verify `CONFIG_APP_PROJECT_VER`, the partition table, and rollback support in the build configuration. Check the image for the actual chip and embedded app version, record its SHA-256, and verify that `build/flasher_args.json` belongs to that build. See [sdkconfig](./sdkconfig) and [sdkconfig.defaults](./sdkconfig.defaults).

The current configuration enables `CONFIG_FW_M1_ACQUISITION`. With ESP-MQTT omitted, the local ESP-IDF v6.1 build fails in `main.c` with `unknown type name 'atomic_uint'`. Pass the component path above to build both USB maintenance and the MQTT runtime. Record firmware compilation and field MQTT acceptance separately. See the build options in [CMakeLists.txt](./CMakeLists.txt) and [main/CMakeLists.txt](./main/CMakeLists.txt).

## First Serial Flash and Port Selection

Verify that the board is an ESP32-C3 RevC with 4 MiB flash, and disconnect the loads. For a previously deployed board, verify its partition layout and follow the site's backup procedure first. `COMx` and `COMy` are placeholders. Use Windows Device Manager to see which port appears when reconnecting each data cable, then substitute the confirmed ports. Close other programs using the port.

| Interface | Use in this firmware |
| --- | --- |
| Native USB Serial/JTAG (GPIO18/19) | When exposed on the board, this can be used for serial flashing and carries the application's binary maintenance RPC. |
| UART0 (onboard or external USB-to-UART adapter) | Text boot logs. It can also be used for flashing if the board wiring and download mode support it. The current firmware has no maintenance RPC on UART0. |
| UART1 / J7, J9, J11 | Modbus RS485 sensor bus. |

For a first flash, run the following from the repository root in the activated ESP-IDF shell. `flash` uses the build's offsets to write the bootloader, partition table, application, and other required images. Confirm that flashing succeeds, then look for `boot: fw=... board=... layout=...` and `maintenance RPC ready (USB Serial/JTAG)` on UART0. A fresh board without a committed configuration reports `no committed config: factory/maintenance boot`. If the download port does not appear, check the data cable and driver, then follow the board instructions to enter download mode.

```powershell
idf.py -C firmware/c3 -p COMx flash
idf.py -C firmware/c3 -p COMy monitor
```

## USB RPC Configuration and Readback

Connect a maintenance client to the **native USB Serial/JTAG** port. The application processes binary frames with a CRC. Requests start with `5A 48`, version `01`, and request flags `00`, followed by a 4-byte little-endian JSON length, UTF-8 JSON (up to 4096 bytes), and a 4-byte little-endian IEEE CRC32. The CRC covers the version through the end of the JSON. Use `{"op":"hello"}` as the JSON payload for the first read-only probe. `hello` returns fields including `ok`, `fw`, `layout`, `boot_id`, `cfg_rev`, `key_set`, `nonce`, and `caps`. See the frame format and implemented request and response fields in [rpc_frame.h](./main/rpc_frame.h) and [maint_rpc.c](./main/maint_rpc.c).

1. Start with `hello`. Only a device with `key_set=false` accepts one-time initialization through `provision.key`. Supply the locally held 32-byte maintenance key as 64 hexadecimal characters in `p.key`. Request a fresh `hello` after provisioning. Use the maintenance key to compute HMAC-SHA256 over the fresh `nonce:boot_id` and submit its 64-character hexadecimal digest in `p.hmac` using `auth`. See [maint_auth.c](./main/maint_auth.c).
2. After authentication, use `config.get` to read the current configuration. With no committed configuration, it returns `{"ok":1,"cfg":null}`. For initial setup or an update, pass the **configuration JSON as a string** in `config.stage`'s `p.blob`. The configuration body is limited to 2400 bytes. Use `schema_version: 1` and a `revision` greater than the committed version. The board, chip, and partition layout must match the device. See the fields and validation in [fw_config.h](./main/fw_config.h) and [fw_config.c](./main/fw_config.c).
3. Use the fields `id`, `op`, and `p` in write requests. Give each request a unique `id` of at most 40 characters, such as a UUID. Confirm `ok:1` and the expected `rev` from `config.stage`, execute `config.commit`, then check the commit reply for `rev` and `reboot_required:1`. If the commit outcome is unclear, read back the revision first. Apply the configuration by rebooting the board with `reboot` or an on-site restart.
4. After reconnecting, run `hello` and `auth` again, then use `config.get` to read the masked committed configuration and `status.get` to check runtime state. Compare `hello.cfg_rev` and the `cfg.revision` from `config.get` against the expected revision. `config.get` omits raw keys, passwords, and tokens. Site identifiers and addresses may still appear and should be treated as private. If the configuration summary exceeds the firmware response buffer, `config.get` returns `e:"internal"`. Use `hello.cfg_rev` to verify the committed revision in that case.

The repository has no general-purpose USB provisioning CLI or ready-to-use web configuration entry point. `config.set`, `session.*`, `profiles.*`, `rs485.*`, and `logs.subscribe` are absent from the current dispatcher. Use `hello.caps` to check the running firmware's supported operations. The `revc-ota` commands `pack`, `publish`, `activate`, and `status` manage OTA releases. For the command set, see the [OTA CLI README](../../tools/ota-cli/README.en.md).

## Layout

| Path | Purpose |
| --- | --- |
| `main/bus_*` | Modbus admission, scheduling, UART, and CRC |
| `main/sensor_profile.c` | Sensor drivers and range/correction semantics |
| `main/telemetry_*` | Capture, JSON, delivery, QoS, and send queue |
| `main/gateway_*` | MQTT 5 sessions, status wire format, and send pump |
| `main/ota_*`, `manifest.c` | OTA state machine, manifest, and reports |
| `main/maint_*`, `rpc_frame.c` | USB framed maintenance RPC |
| `host_tests/` | Host-side C17 tests and independent Node/Python checks |

## Partitions and OTA

| Layout | App slot | Notes |
| --- | ---: | --- |
| `legacy-c3-4m-v1` | 2031616 bytes | Baseline-compatible layout, no storage partition |
| `revc-4m-v1` | 1572864 bytes | Dual OTA slots and a storage partition |

Active pointers are not interchangeable across layouts. Never perform direct App OTA across layouts; migration requires a separate approved serial process. Never use a merged full-chip image, bootloader, or partition table as an App OTA artifact.

With bootloader rollback enabled, a newly booted application remains pending until it completes self-checks and confirms validity. The device must report `applied` after download, verification, reboot, and confirmation. Then check the report and fresh telemetry per device. See the [OTA Upgrade Manual](../../docs/ota-upgrade-manual.en.md).

If a connected device does not start OTA, check clock trust using `status.get`. Follow the USB maintenance session procedure to check SNTP or set the clock with authenticated `time.set`, then check OTA again. [Project Design Document](../../docs/project-design.en.md)

## Host Tests

Run from the repository root in Windows PowerShell. Install Python 3 available as `python` on `PATH`, plus a host C17 compiler that can compile and link a Windows executable. The script checks a valid `-Zig` path first, then a valid `$env:HOST_CC` path, then `zig.exe`, `gcc.exe`, `clang.exe`, and `cc.exe` on `PATH`, in that order. It invokes Zig as `zig cc` and passes GNU-style flags to GCC or Clang. Use GCC 8 or newer. Run with your approved local PowerShell execution policy.

```powershell
python --version
powershell -NoProfile -File .\firmware\c3\host_tests\run_host_tests.ps1
```

If the compiler is not on `PATH`, set `$env:HOST_CC = 'C:\path\to\zig.exe'` first or append `-Zig 'C:\path\to\zig.exe'` to the script command. It reports the compiler and version and generates `firmware/c3/build/host_tests/test_portable.exe`. A full pass for the current suite includes these lines.

```text
COMPILE_EXIT=0
292 checks, 0 failed
RUN_EXIT=0
all vectors agree with zlib/hexl reference implementations
VECTORS_EXIT=0
HOST TESTS: PASS
```

If no compiler is found, the script exits with code `2`. If it prints `VECTORS_SKIPPED`, only the C checks ran, even if it ends with `HOST TESTS: PASS`. Install Python 3 and rerun the script, or check the golden vectors separately with `python .\firmware\c3\host_tests\check_vectors.py`. Each `host_tests/*/run.cmd` is a separate suite with its own tooling requirements. See [run_host_tests.ps1](./host_tests/run_host_tests.ps1).

This script covers portable C17 logic and Python reference vectors. The target build, serial flashing, applied USB configuration, RS485, MQTT, OTA, and long-term stability require separate verification.

The OTA client requires trusted time and a configured CA. Investigate the endpoint configuration or service if it returns 3xx. The client disables automatic redirects. The production overlay still needs a target build and test-board acceptance. [OTA sequence](../../docs/architecture.en.md#c3-ota)

## Production Flash Hardening (Secure Boot and Flash Encryption)

Production builds for delivered devices layer [`sdkconfig.prod`](./sdkconfig.prod) on top of `sdkconfig.defaults`:

```bash
SDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.prod" idf.py build
```

- `CONFIG_SECURE_BOOT` (V2, RSA): bootloader and app images must carry a valid signature; unsigned images are rejected.
- `CONFIG_SECURE_FLASH_ENC_ENABLED` (Release mode): flash contents are stored encrypted; the UART download mode is degraded to ciphertext read-only.
- `CONFIG_NVS_SEC_KEY_PROTECT_USING_EFUSES`: NVS keys are derived from eFuses, so no `nvs_keys` partition is needed. The `legacy-c3-4m-v1` / `revc-4m-v1` layouts stay unchanged and the server-side LAYOUTS slot-capacity checks are unaffected.
- Generate and store the signing key offline with `espsecure.py generate-signing-key`; load it only on the production signing host. No private keys live in the repository or regular build machines.
- Burning eFuses is irreversible: complete the full OTA acceptance on a test device before production flashing. Devices already shipped without hardening cannot be upgraded remotely; they require a return-to-factory serial visit — this is the remediation boundary for review findings H-4/M-5.

## Security and Change Boundary

- Do not store Wi-Fi, MQTT, TLS, device-token, or private-key credentials in source, build directories, or documentation.
- Do not log complete credentials, device backups, or raw packet captures.
- Before release, verify partition layout, app-slot capacity, manifest size, and SHA-256.
- Source changes require host tests, target builds, and applicable hardware acceptance. Documentation-only changes do not alter firmware behavior.

## License

Copyright (c) 2026 不知名网友. All rights reserved. [LICENSE](../../LICENSE).
