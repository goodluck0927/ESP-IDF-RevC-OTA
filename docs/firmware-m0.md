# Firmware M0 — Verification Entry, Toolchain, and Test Status

This document records the M0 firmware verification performed by the T2 audit
(2026-11-16): what is verified on the host, which toolchain versions were
used, which partition layout is active, and — explicitly — what is **not**
verified on real hardware.

The physical acceptance items O01–O08 from the system design document are
**not** claimed as passed: no ESP32-C3 board was connected during this task
(serial/flash/monitor/device operations were out of scope by hard constraint).
Everything below is host-side and build-side verification only.

## Host verification entry

```powershell
cd F:\ESP-IDF-RevC-OTA\firmware\c3\host_tests
powershell -NoProfile -File .\run_host_tests.ps1 [-Zig <path-to-zig.exe>]
```

No `-ExecutionPolicy Bypass` is needed or permitted; the script's own header
forbids policy-skip flags (this entry was corrected in the T2-R2 rework).

`run_host_tests.ps1` is the single reproducible entry. It:

1. Resolves a host C17 compiler in this order: the `-Zig` argument
   (any clang-compatible `cc` works: zig cc, clang, gcc), then `$env:HOST_CC`,
   then `zig.exe`/`gcc.exe`/`clang.exe`/`cc.exe` on PATH. If none is found it
   prints instructions and exits 2 (a missing tool is never reported as
   "verified").
2. Compiles `host_tests/test_portable.c` together with the eight portable core
   modules (`crc32.c`, `semver.c`, `mini_json.c`, `rpc_frame.c`, `manifest.c`,
   `fw_config.c`, `ev_ring.c`, `confirm_policy.c`) as C17 with `-Wall -Wextra
   -DFW_HOST_BUILD`, and **really
   executes** the resulting binary (cross-compiles are never used as a
   substitute for execution). Output goes to
   `firmware/c3/build/host_tests/test_portable.exe` (inside the gitignored
   `firmware/*/build/` tree).
3. Runs `check_vectors.py` (pure Python, no compiler required) which
   cross-checks the C implementation's golden CRC/frame/blob vectors against
   `zlib.crc32` and `struct`.

Expected result on a clean run (zig 0.17.1, 2026-11-16, R2):

```
CC      : <resolved host compiler>
SOURCES : 9 files
COMPILE_EXIT=0
262 checks, 0 failed      (test_portable.c host suite)
RUN_EXIT=0
16 vector PASS lines      (check_vectors.py; all agree with zlib reference)
VECTORS_EXIT=0
HOST TESTS: PASS
```

The script echoes `COMPILE_EXIT`, `RUN_EXIT`, `VECTORS_EXIT` explicitly so the
three exit codes can be recorded as evidence. Any non-zero exit fails the run.

What the host suite covers (see `test_portable.c` for the exhaustive list):
CRC-32 vectors and streaming equivalence; strict SemVer 2.0 parsing/ordering
including numeric vs. alphabetic prerelease identifiers, the 2147483647
numeric-component cap (32-bit wrap values such as 4294967297 are rejected,
not truncated), the 255-character total-length cap, and empty prerelease/
build segment rejection; the mini_json parser (escapes, duplicate-key
rejection, depth limit, trailing data, leading-zero numbers, `\u0000`
rejection in both string values and keys, and `mj_str` strict no-truncation
— an overlong destination fails with its content untouched); RPC frame
encode/decode round trips (whole-frame and byte-at-a-time feeding, CRC
mismatch → resync, length overflow, reserved-flag rejection, zero-payload
frames, and NULL-payload-with-nonzero-length rejection at encode); manifest
validation (safe-integer `schema_version === 1`, semver fields, chip/board/
layout binding, config schema window, release-id pattern
`[a-z0-9][a-z0-9._-]{0,126}` with no "..", canonical file URL
`/device/v1/ota/files/<release_id>/app.bin` matched exactly, file
path/size/sha/URL same-origin policy, slot-size boundary 0x1F0000 accepted /
0 rejected, lowercase-strict 64-hex sha equality); event-ring sequence/
capacity behavior and the confirm-policy gates; and the config blob round
trip (RCFG header, CRC over body, pack↔unpack symmetry, masked JSON
redaction — a quoted SSID containing `"` and `\` survives the round trip
and the masked form still parses as JSON — and policy validation
boundaries: ntp interval 15000/86400000 accepted, 86400001 and 32-bit wrap
values such as 4294982296 rejected; unknown `chip`/`board` values are
rejected and factory defaults no longer validate sentinels like
`revision 999` / `chip esp8266`; port must be 123; OTA base_url must be
https; factory-state default config passes structural validation only).

## Toolchain versions (pinned for this task)

| Tool | Version | Notes |
|------|---------|-------|
| Zig (host C17 compiler) | 0.17.1 | Official release zip `zig-x86_64-windows-0.17.1.zip`, size 100343666, SHA256 `b03f477a1943673e02aca0f570e8030dffd536ce1f45cbc4d3326ec31159562e` from https://ziglang.org/download/index.json; downloaded over HTTPS from the official community mirror `zig.linus.dev` and SHA256-verified against the official index. Portable install in the task temp dir; not committed, no system PATH change. `zig cc` provides the clang C17 frontend. |
| ESP-IDF | v6.1.0 | `C:\Espressif\v6.1\esp-idf` |
| Cross compiler | riscv32-esp-elf-gcc 15.2.0 | crosstool-NG `esp-15.2.0_20251204` |
| CMake | 4.0.3 | `C:\Espressif\tools\cmake\4.0.3` |
| Ninja | 1.12.1 | `C:\Espressif\tools\ninja\1.12.1` |
| ccache | 4.12.1 | enabled via the EIM profile |
| Python (IDF venv) | `C:\Espressif\tools\python\v6.1\venv` | used for `idf.py`, `gen_esp32part.py`, `check_vectors.py` |

The IDF environment is entered via `C:\Espressif\tools\Microsoft.v6.1.PowerShell_profile.ps1`
(EIM-generated profile: sets `IDF_PATH=C:\Espressif\v6.1\esp-idf`,
`IDF_TOOLS_PATH=C:\Espressif\tools`, prepends the tool paths). The stock
`export.ps1` does not work with this EIM installation because it expects the
legacy `python_env` layout.

## Build

Full firmware build (incremental over the existing configured `build/`,
no sdkconfig reset, no set-target re-run):

```powershell
. C:\Espressif\tools\Microsoft.v6.1.PowerShell_profile.ps1
idf.py -B F:\ESP-IDF-RevC-OTA\firmware\c3\build -C F:\ESP-IDF-RevC-OTA\firmware\c3 build
```

Result (2026-11-16, T2-R2 rework): `IDF_BUILD_EXIT=0`, `Project build
complete`. Evidence: `evidence/T2/firmware_build_r2.txt` (+ `.exit.txt`).
Two practical notes from the R2 runs: (a) when this flow is launched from a
Git-Bash child process, the inherited `MSYSTEM` variable must be removed
first (`Remove-Item Env:\MSYSTEM`) — IDF refuses to start under MSys/Mingw —
and (b) the on-target build caught one real defect that the host stubs had
masked: the v1 attempt-record dual-read in `ota_state.c` tested
`ESP_ERR_NVS_INVALID_SIZE`, an error name that does not exist in real IDF
headers (for a smaller stored blob in a larger buffer `nvs_get_blob` returns
`ESP_OK` with the actual length); it now keys on `ESP_OK` + length and the
build is clean.

| Artifact | Size (R2) |
|----------|------|
| `build/esp32c3_ota.bin` | 1,004,832 bytes (0xf5520); `check_sizes.py` reports 0xfaae0 (51%) free in the smallest app partition (0x1f0000) |
| `build/bootloader/bootloader.bin` | 21,296 bytes (0x5330, 35% free) |
| `build/esp32c3_ota.elf` | 11,394,880 bytes |

## Partition layout selection

Two layouts exist and are **not** interchangeable; application OTA never
switches layout (a mismatched manifest is rejected with `MANIFEST_ERR_LAYOUT`):

| Layout | CSV | Status |
|--------|-----|--------|
| `legacy-c3-4m-v1` | `firmware/c3/partitions.csv` | **Active.** Selected by the current `sdkconfig` (`CONFIG_PARTITION_TABLE_CUSTOM_FILENAME="partitions.csv"`); nvs 0x9000/0x6000, phy_init 0xf000/0x1000, otadata 0x10000/0x2000, ota_0 0x20000/0x1F0000, ota_1 0x210000/0x1F0000 |
| `revc-4m-v1` | `firmware/c3/partitions-revc.csv` | CSV validated (`gen_esp32part.py`, exit 0) but **not flashed** and not the active sdkconfig target: nvs 0x9000/0x6000, otadata 0xf000/0x2000, phy_init 0x11000/0x1000, ota_0 0x20000/0x180000, ota_1 0x1a0000/0x180000, storage 0x320000/0xe0000 |

Both CSVs were validated with the official
`components/partition_table/gen_esp32part.py` (exit 0; R2 evidence:
`evidence/T2/partition_legacy_r2.txt` + `.exit.txt` with `LEGACY_EXIT=0`,
`evidence/T2/partition_revc_r2.txt` + `.exit.txt` with `REVC_EXIT=0`, each
log containing the parsed-table dump), and both match the
runtime probe tables in `firmware/c3/main/layout_detect.c` exactly
(label, offset, size, type, subtype per probe; extra data/app partition
tolerance for coredump). At boot the firmware probes the actual flash
partition table and only accepts OTA manifests whose `partition_layout`
matches the probed layout; `NULL`/`""`/unknown device layouts reject every
manifest. The R2 app image (0xf5520 = 1,004,832 bytes) also fits the
smaller revc slot: 1,004,832 < 0x180000 = 1,572,864.

Switching from legacy to revc layout requires an explicit serial migration
with a backup (see the header comment in `partitions-revc.csv`); it cannot be
done over application OTA.

## Not verified on real hardware (explicit limitations)

- **O01–O08 physical acceptance: NOT performed.** No C3 device was connected;
  flashing, monitoring, and serial operations were forbidden for this task.
  Nothing here claims otherwise.
- Real NVS persistence across reboots (attempt record CRC repair path,
  blocklist rotation, report queue draining) — logic audited and host-tested
  at the pure-function level only.
- Actual OTA end-to-end over Wi-Fi/TLS/HTTP against a server, download
  chunking on a live link, SNTP time acquisition, and maintenance RPC over
  the USB-Serial-JTAG port.
- The rollback/confirm path on real hardware (`esp_ota_mark_app_valid_...`,
  boot-cycle behavior) — code paths were audited against design §9.1
  (confirmation before network) but never exercised on a device.
- `selfcheck` hardware probes (flash size, slot image headers, stack HWM)
  run on-device only.
- Closed during the T2-R1 rework (tracked here because the audit flagged
  it): the maintenance event ring is now mutex-protected with ISR-safe
  critical sections (`ev_ring.c`), and USB transmission is submitted
  outside `portENTER_CRITICAL`, so the previously documented
  `maint_rpc_eventf` data race no longer exists. Remaining known behavior
  (documented, not a defect): an OTA download that fails on the network
  leaves the already-queued informational `downloading` report in NVS; it
  is delivered on the next drain (no state corruption).
- `manifest.c` bounds its input buffer at a static 4096 bytes
  (`MANIFEST_BUF_MAX`), while the shared contract ceiling is 65536
  (`MANIFEST_MAX_JSON_CHARS`). Manifests larger than 4096 bytes are
  rejected by size rather than parsed; this static-memory bound is
  deliberate for M0 and is far above any manifest this system generates
  (exactly one app file per release).
- All host/build verification above ran on Windows 11 only (zig cc as the
  host C17 compiler; ESP-IDF v6.1 via the EIM profile). No Linux/macOS
  host run was performed.
- The OTA report queue limit (`OTA_REPORT_MAX` 1280 bytes per report,
  8-entry NVS ring) and the attempt-record v1→v2 layout migration are
  proven by host-level tests plus worst-case size arithmetic and NVS
  entry-budget math, not by device-level NVS wear/GC behavior over time.
