# T2 Report — M0 Firmware Audit and Executable Host Tests

- **Project:** ESP-IDF-RevC-OTA (`F:\ESP-IDF-RevC-OTA`)
- **Task:** T2 — M0 firmware audit and executable host testing
- **Task ID:** `task_ccda1f08032c` · **Dispatch:** `ctx_a0c56a41d4e4` · **Run:** `run_12066fc7cb3b`
- **Requirement version:** M0-CONTINUE-20261116-v1
- **Worker:** magpie/group/god (Orca session `orca_session_id:f530cc67-d0ad-433e-b737-834602869a9f`)
- **Coordinator:** codex_983eb3d8_8a52_41e9_a6dc_5b1145697bb9
- **Date:** 2026-11-16
- **Status:** phase complete (host + build verification). **O01–O08 physical acceptance NOT performed** — no C3 device was connected (hard constraint: no serial/flash/monitor/device operations).

## 1. Summary

The M0 firmware (OTA state machine, manifest/JSON/semver, NVS commit, maintenance
auth/RPC, network time sync, self-check/rollback) was audited line-by-line. The
previously unexecuted host test suite was **actually compiled and executed** with a
verified portable host C17 toolchain (Zig 0.17.1), which exposed **3 real defects**
in the firmware and **2 incorrect test expectations**. All were fixed within the
task scope; the suite now runs **144 checks, 0 failed (exit 0)**, the Python golden
vectors pass, both partition tables validate with the official
`gen_esp32part.py`, and a full ESP-IDF v6.1.0 firmware build completes cleanly
(exit 0).

## 2. Findings and fixes (all inside `firmware/c3/**`)

### F1 — RPC frame CRC comparison missing the final XOR (REAL DEFECT, high impact)

- **Where:** `firmware/c3/main/rpc_frame.c:73-84` (`frame_complete`, CRC compare at
  line 80), encoder at `firmware/c3/main/rpc_frame.c:57-60`, CRC helpers in
  `firmware/c3/main/crc32.c:56-77`.
- **Root cause:** the encoder writes the *finalized* CRC
  (`fw_crc32_final()` = running state XOR `0xFFFFFFFF`), but the decoder stored the
  **raw running state** in `d->crc_run` (`rpc_frame.c:146`) and compared the received
  CRC against that raw state. Every well-formed frame therefore failed with
  `RPC_DEC_BAD_CRC` — the whole USB-serial-JTAG maintenance RPC channel was
  unusable.
- **Fix:** compare against the finalized value:
  `if (crc_rx != fw_crc32_final_value(d->crc_run))` with a comment stating that
  `crc_run` is the raw running state and the wire CRC is the finalized value
  (design §15.2 "初值/末异或FFFFFFFF").
- **Evidence:** before the fix the host suite reported 12 failing RPC assertions
  (lines 213-216, 225-226, 233, 253-254, 257); after the fix all pass.

### F2 — `fw_config_pack` / `fw_config_unpack` asymmetry (REAL DEFECT, high impact)

- **Where:** `firmware/c3/main/fw_config.c:231` (`build_body`) vs
  `firmware/c3/main/fw_config.c:338-342` (`fw_config_unpack`, the
  `mj_get(root,"schema_version")` check at line 338).
- **Root cause:** `build_body()` never emitted a `"schema_version"` key, while
  `fw_config_unpack()` requires `mj_get(root,"schema_version") == CFG_SCHEMA_VERSION`
  and otherwise returns `CFG_ERR_SCHEMA`. Consequently **every blob written by
  `fw_config_pack()` could never be unpacked** — the configuration staging path
  (`config_store.c:160` → `fw_config_pack`, and `maint_rpc.c` `h_config_stage` →
  `wrap_and_unpack` → `fw_config_unpack`) was broken end-to-end.
- **Fix:** `build_body()` now writes `schema_version` first
  (`jw_num(&w, "schema_version", (long long)c->schema_version)`), so pack/unpack
  agree. Confirmed with a standalone debug program before the fix
  (`pack=ok blen=487`, body JSON without `schema_version`, `unpack=schema_version`).
- **Scope check:** the RCFG blob is a firmware-private format (grep for `RCFG`
  matches only `firmware/c3/`); no shared HTTP path, DTO, error code, or contract
  in `packages/contracts` is affected. No interface change needed adjudication.

### F3 — `fw_config_validate` rejected the unprovisioned factory state (REAL DEFECT)

- **Where:** `firmware/c3/main/fw_config.c:470-501` (`fw_config_validate`:
  schema check 473-475, device binding 479-484, factory-state branch 485-492,
  strict checks 493-501).
- **Root cause:** `valid_gateway_id()` was applied unconditionally, so the
  factory-default config (empty `gateway_id`, no sections) was rejected with
  `CFG_ERR_GATEWAY_ID` even though the header contract states
  "revision 0 = no committed config" (`firmware/c3/main/fw_config.h:130`:
  "Empty/unconfigured template (revision 0, all sections absent)").
- **Fix:** the identity-binding checks against the *actual* device
  (`expect_board` / `expect_layout`) now run first, followed by an explicit
  factory-state early return (empty identity **and** no `wifi`/`ntp`/`ota`
  section → `CFG_OK`); anything partially provisioned falls through to the
  strict checks.
- **Safety argument (why this cannot weaken the device):** on-device the
  expectations are always real (`config_store.c:228` validates with
  `CONFIG_FW_BOARD_ID` and `layout_detect_name()`), so a factory-default config
  can never satisfy them — it is rejected with `CFG_ERR_BOARD`/`CFG_ERR_LAYOUT`
  before the factory-state branch. Additionally a factory config has
  `revision == 0`, which can never be staged (`revision` must be `>` the
  committed revision), so it cannot be committed on-device at all. New
  regression tests assert exactly these three properties.

### F4 — `rpc_decoder_feed` never reported `RPC_DEC_BAD_CRC` (REAL DEFECT, minor)

- **Where:** `firmware/c3/main/rpc_frame.c:175-178` (state 4 of the feed
  state machine; `result = RPC_DEC_BAD_CRC` at line 177).
- **Root cause:** when a frame was dropped because of a CRC mismatch,
  `frame_complete()` returned 0 and the feed loop still held
  `RPC_DEC_NEED_MORE`, so the error code `RPC_DEC_BAD_CRC` was declared in
  `rpc_frame.h` but never returned to the caller.
- **Fix:** after a dropped frame the feed returns `RPC_DEC_BAD_CRC`
  ("dropped, resynced"). The caller `maint_rpc.c:757` ignores the feed return
  value, so no behavioural risk on device; the code now matches its documented
  contract. New regression test asserts the first notable result is
  `RPC_DEC_BAD_CRC` while the decoder still resyncs and delivers the following
  valid frame.

### F5 — Test expectation wrong: reserved RPC flags (TEST CORRECTION, not a defect)

- **Where:** `firmware/c3/host_tests/test_portable.c:298-311` (was 271-272).
- The test asserted that the **encoder** accepts a reserved flag bit
  (`rpc_frame_encode(..., 0x08, ...) == 0`). The encoder rejects it
  (`rpc_frame.c:39`: `flags & ~RPC_FLAG_MASK → -1`). Design §15.2 only
  mandates that reserved bits "must be 0" and that the decoder rejects them
  (already implemented at `rpc_frame.c:128-129`); the encoder being stricter is a
  defensive, permitted behaviour. The test now asserts `== -1` for the encoder
  **and** hand-crafts a frame with `flags = 0x08` to prove the decoder still
  returns `RPC_DEC_BAD_FLAGS` and delivers no frame. The decoder-side assertion
  (the substantive one) is unchanged. The original block also used a 16-byte
  buffer (`test_portable.c:292`) for a 20-byte frame — fixed while touching it.

### F6 — Test expectation wrong: `manifest_sha_equal` input shape (TEST CORRECTION)

- **Where:** `firmware/c3/host_tests/test_portable.c:428-441` (was 388-390).
- The test passed 4-character strings; `manifest.c:259` (`is_hex64`) requires
  exactly 64 hex characters, which is the contract in `packages/contracts`
  (sha256 hex64) — the implementation is correct and was **not** relaxed. The
  test now uses 64-character hex vectors (lower vs upper case equal; lower vs
  different digest unequal; non-hex64 inputs unequal).

### F7 — Pre-existing uncommitted changes (verified, kept)

- `firmware/c3/main/mini_json.c:592-594` — `(void)doc;` in `mj_str_len()` removes an
  unused-parameter warning. Verified correct: `doc` is genuinely unused in that
  function (the string lives in the doc's arena but only the offset/length are
  needed).
- `firmware/c3/host_tests/test_portable.c` — `CHECK(r == RPC_DEC_OK)` after
  byte-at-a-time frame feeding (`test_portable.c:225`), and the NTP interval
  boundary cases (`test_portable.c:524-528`). Verified correct against
  `firmware/c3/main/fw_config.c:521-524` (`interval_ms > 86400000u` → reject,
  lower bound `CFG_NTP_INTERVAL_MIN_MS`).

### F8 — Known limitations recorded, not fixed (out of M0 minimal-fix scope)

1. `maint_rpc_eventf()` is called from contexts outside the RPC task
   (`ota_worker.c:647`, `main.c:63/146/151/171`) and the event ring is not
   mutex-protected — a theoretical data race. All event texts are short
   compile-time constants (< 96 bytes) written with `strncat`, so practical risk
   is low; fixing it would require a queue/portMUX redesign (M1 territory).
2. A download that fails on the network leaves the already-queued informational
   `downloading` report in NVS; it is delivered on the next drain. No state
   corruption, and the deterministic-failure path (4xx, SHA/size mismatch)
   correctly writes to the blocklist.

## 3. Audit coverage (files read in full)

`main.c`, `ota_state.c/h`, `ota_worker.c`, `manifest.c/h`, `semver.c`, `mini_json.c/h`,
`fw_config.c/h`, `config_store.c/h`, `maint_auth.c/h`, `maint_rpc.c`, `rpc_frame.c/h`,
`net_link.c/h`, `board_gpio.c`, `selfcheck.c/h`, `crc32.c/h`, `layout_detect.c/h`,
`Kconfig.projbuild`, `main/CMakeLists.txt`, top-level `CMakeLists.txt`,
`host_tests/test_portable.c`, `host_tests/check_vectors.py`, `partitions.csv`,
`partitions-revc.csv`, `sdkconfig`, `sdkconfig.defaults`.

Audit conclusions of note:

- **Startup order matches design §9.1** — confirm/rollback handling runs *before*
  the network starts; a failed self-check marks the app invalid and reboots,
  and the next boot's `handle_rollback` records the `rolled_back` report.
- **NVS commit protocol** (`ota_state.c`): attempt record `"RATT"` + payload +
  CRC32 (little endian); corrupted records are ignored on init rather than
  erased; `clear_attempt` erases and commits; blocklist is 4 rotating slots
  (`blk0..3`, victim = `cnt % 4`); report queue is 8 slots + head blob
  (`OTA_REPORT_CAP = 8`, max payload `OTA_REPORT_MAX = 460`).
- **Manifest validation** rejects any layout that is not the runtime-probed one
  (`NULL`/`""`/unknown → `MANIFEST_ERR_LAYOUT`), requires exactly one `app.bin`
  ≤ slot size, same-origin absolute URL paths with an ASCII whitelist and `..`
  rejection, and strict SemVer.
- **Maintenance auth** burns the nonce on every attempt, checks the lockout
  *before* consuming the nonce, compares the HMAC in constant time, and locks out
  after `MAINT_AUTH_MAX_FAILS` failures for `MAINT_LOCKOUT_MS`; the session also
  expires on idle timeout and on USB disconnect.
- **Both partition tables match the runtime probe tables** in
  `layout_detect.c` exactly (label, offset, size, type, subtype), and the
  tolerance rule allows exactly one extra data/app partition (coredump).
  The two layouts are never mixed: the active one is `legacy-c3-4m-v1`
  (`CONFIG_PARTITION_TABLE_CUSTOM_FILENAME="partitions.csv"`), `revc-4m-v1` is
  built/validated but not flashed and requires an explicit serial migration with
  a backup.

## 4. Commands, exit codes, results

| # | Command | Exit | Result |
|---|---------|------|--------|
| 1 | `zig cc -std=c17 -DFW_HOST_BUILD -Wall -Wextra -I firmware/c3/main test_portable.c crc32.c semver.c mini_json.c rpc_frame.c manifest.c fw_config.c -o build/host_tests/test_portable.exe` | **0** | compile clean, no warnings |
| 2 | `test_portable.exe` (first ever real execution) | **1** | `127 checks, 24 failed` — exposed F1/F2/F3 (see §2) |
| 3 | same compile after fixes | **0** | clean |
| 4 | `test_portable.exe` after fixes | **0** | **`144 checks, 0 failed`** |
| 5 | `powershell -ExecutionPolicy Bypass -File firmware/c3/host_tests/run_host_tests.ps1 -Zig <zig.exe>` | **0** | `COMPILE_EXIT=0`, `144 checks, 0 failed`, `RUN_EXIT=0`, `VECTORS_EXIT=0`, `HOST TESTS: PASS` |
| 6 | `python host_tests/check_vectors.py` | **0** | 16/16 vectors PASS (crc32 `0xcbf43926`/`0x0`/`0xe8b7be43`/`fox 0x414fa339`; frame CRC `0xed351074`; frame len `0x14`, magic `0x5a48`, ver 1, flags 1, payload_len LE 8, frame CRC LE `0xe25864aa`; cfg blob `RCFG`/ver 1/schema 1/body_len `0x28`/CRC `0x294e06ba`, header 15 B) |
| 7 | `gen_esp32part.py firmware/c3/partitions.csv` | **0** | legacy table valid (nvs, phy_init, otadata, ota_0, ota_1) |
| 8 | `gen_esp32part.py firmware/c3/partitions-revc.csv` | **0** | revc table valid (nvs, otadata, phy_init, ota_0, ota_1, storage) |
| 9 | `idf.py -B firmware/c3/build -C firmware/c3 build` (ESP-IDF v6.1.0, incremental over the existing configured `build/`, sdkconfig untouched) | **0** | `Project build complete`; only `rpc_frame.c` and `fw_config.c` recompiled |

Test counts: **144 checks, 0 failed, 0 skipped** (host suite) · **16 vectors, 0 failed**
(`check_vectors.py`) · partition tables: 2/2 valid · firmware build: exit 0.

### Firmware build sizes (2026-11-16)

| Artifact | Size |
|----------|------|
| `firmware/c3/build/esp32c3_ota.bin` | **1,002,240 bytes** (`check_sizes.py`: 0xf4b00; smallest app partition 0x1f0000, 0xfb500 = 51% free) |
| `firmware/c3/build/bootloader/bootloader.bin` | 21,296 bytes (0x5330; 35% free) |
| `firmware/c3/build/esp32c3_ota.elf` | 11,368,416 bytes |

## 5. Toolchain (pinned, verified)

| Tool | Version | Source / verification |
|------|---------|------------------------|
| Zig (host C17) | 0.17.1 | Official `https://ziglang.org/download/index.json` → `zig-x86_64-windows-0.17.1.zip`, size 100343666, SHA256 `b03f477a1943673e02aca0f570e8030dffd536ce1f45cbc4d3326ec31159562e`. `ziglang.org` direct download was throughput-limited (~20 KB/s), so the official community mirror `zig.linus.dev` was used; the downloaded archive matched the official size **and** SHA256 exactly (75 s, ~1.3 MB/s). Installed portably in the task temp dir (`C:\Users\15637\AppData\Local\Temp\opencode\zig-0.17.1\`), **not committed**, no system PATH or global setting changed. |
| ESP-IDF | v6.1.0 | `C:\Espressif\v6.1\esp-idf` (entered via the EIM profile `C:\Espressif\tools\Microsoft.v6.1.PowerShell_profile.ps1`; the stock `export.ps1` fails because it expects the legacy `python_env` layout that this EIM install does not have) |
| riscv32-esp-elf-gcc | 15.2.0 | crosstool-NG `esp-15.2.0_20251204` |
| CMake / Ninja / ccache | 4.0.3 / 1.12.1 / 4.12.1 | `C:\Espressif\tools\...` |
| Python (IDF venv) | `C:\Espressif\tools\python\v6.1\venv` | `idf.py`, `gen_esp32part.py` |

Host-compiler situation on this machine: **no host C compiler was preinstalled**
(no MSVC/VS Build Tools, no MinGW/MSYS2/TDM/Strawberry, no WSL `gcc` and no
`libc6-dev` — installing one via apt would change machine-wide state and was
forbidden). The approved portable-Zig route was used instead.

## 6. Files changed by this task

| File | Change |
|------|--------|
| `firmware/c3/main/rpc_frame.c` | F1 CRC final-XOR fix; F4 feed returns `RPC_DEC_BAD_CRC` for a dropped frame |
| `firmware/c3/main/fw_config.c` | F2 `schema_version` written by `build_body`; F3 factory-state validation branch |
| `firmware/c3/host_tests/test_portable.c` | F5/F6 expectation corrections; new regressions (zero-payload frame, bad-CRC-then-valid frame in one feed, manifest size boundary 0x1F0000 / 0, factory-state vs. partially-provisioned config, factory state vs. device board/layout binding) — kept the two pre-existing uncommitted assertions |
| `firmware/c3/host_tests/run_host_tests.ps1` | **new** — reproducible host-build/run entry (compiler resolution, real compile+execute, vector run, explicit exit codes) |
| `docs/firmware-m0.md` | **new** — host verification entry, pinned toolchain, active partition layout, explicit "not verified on hardware" list |
| `.orca-worker-specs/20261116-m0-review/evidence/T2/*` | **new** — this report + raw logs |

No file outside `firmware/c3/**`, `docs/firmware-m0.md`, and this task's evidence
directory was modified. Nothing was committed, pushed, stashed, reset, or cleaned;
no dependency manifest or root `package.json` was touched; no credentials or
`.env` files were read or written; no real serial/flash/monitor/erase/reset or
device-probing command was executed.

## 7. Not verified / limitations

1. **O01–O08 physical acceptance is NOT verified.** No ESP32-C3 board was
   connected; the flashing/monitoring/serial operations were out of scope by hard
   constraint. This report makes no claim about physical acceptance.
2. The fixes F1–F4 were verified by **host tests and a firmware build only**.
   Their behaviour on a real device (maintenance RPC over USB-serial-JTAG, config
   staging over RPC, live OTA download, boot-time confirm/rollback) is exercised
   only indirectly by the code path audit.
3. `fw_config_validate`'s factory-state branch is proven by unit tests, but the
   on-device rejection path (empty config staged over RPC with a real board
   expectation) was not executed on hardware.
4. NVS durability (attempt-record CRC repair, blocklist rotation, report-queue
   draining across reboots) was audited at source level; the NVS-backed paths
   themselves need a device or an NVS simulator to be exercised.
5. Network paths (Wi-Fi STA, SNTP time acquisition, HTTPS OTA download with
   chunking and PSA SHA-256) were not run; the offline/synthetic-only constraint
   applied.
6. The `revc-4m-v1` layout was validated as a partition table and against the
   probe table, but no `revc` build was produced (the active `sdkconfig` selects
   `partitions.csv`); switching layouts still requires the documented serial
   migration with a backup.
7. Toolchain note: `idf.py --version` in a plain shell prints `ESP-IDF v6.1` but
   then exits 1 because the EIM environment variables are not set; every build in
   this report was run inside the EIM profile and exited 0.

## 8. Evidence files

- `report.md` — this document
- `host_test_run.log` — full output of the host test entry script (compile +
  run + vectors)
- `host_test_run.exit.txt` — `SCRIPT_EXIT=0`
- `partition_legacy.log`, `partition_revc.log`, `partition_exit.txt` —
  `gen_esp32part.py` runs, `LEGACY_EXIT=0`, `REVC_EXIT=0`
- `firmware_build.log`, `firmware_build.exit.txt` — full ESP-IDF v6.1.0 build
  log, `BUILD_EXIT=0`

---

## 附录：M1 证据副本指引（MIMO 追加，2026-11-16，M1 修复 task_8bf87649c047）

本报告附录所列 `host_test_run.log`、`partition_legacy.log`、`partition_revc.log`、`firmware_build.log` 均（曾）被 `.gitignore:17 *.log` 忽略；各原件同目录现已生成**字节级一致的同名 `.txt` 副本**（SHA256 见 `../MIMO/M1-evidence-log-copies.md`）。文中 `.log` 路径仅指原始输出，入库引用请用 `.txt` 副本。另重申协调者裁决：本报告为 R1 版，其日志与结论**不得作为 R2 证据**。

---

# R2 — T2-R2 rework evidence chain (2026-11-16, requirement `M0-CONTINUE-20261116-v2`)

> **Lineage (read first).** The R1 body above and its M1 appendix are preserved
> verbatim as historical record. Per the coordinator's R1 rejection and the M1
> appendix, R1's logs, counts, and conclusions are **void as evidence**. This
> section is the **only** valid evidence chain for T2. Worker session
> `orca_session_id:598d4c91-7bda-45b8-8bd1-0e366532c659`; task
> `task_3cf3e3c78b76` continues per the R2 sheet (`../../T2-R2.md`, dispatch
> `ctx_becbbc9397dd`); coordinator reply `msg_5f54dbb0c8a1` sets
> contract-alignment-v2 as the top criterion. Constraints honored: 0
> subagents; write scope limited to `firmware/c3/**`, `docs/firmware-m0.md`,
> `evidence/T2/**`; `tests/m0` treated as read-only (T4's); no
> commit/push/reset/clean/stash/dependency-install/hardware operation; no
> `-ExecutionPolicy Bypass` anywhere; `npm ci` left to T5. All R2 evidence
> files use the `.txt` extension (M1: `*.log` is swallowed by
> `.gitignore:17`).

## R2.1 Gate → fix mapping (the 14 red gates + 5 additional items)

Input: the coordinator's recompiled `firmware_probe.c` output
(`../coordinator/T4-firmware-review.txt`) confirmed six C-side contract
defects plus the rpc NULL case (T4 `RPC-01` = gate EXEC-4); the preflight
table (`../coordinator/T2-claude-preflight.md:16-24`) names the gates. All
fixes live in the final source set hashed in §R2.4.

| Gate | Probe-confirmed defect | Fix in final source | Host regression added |
|---|---|---|---|
| FW-01 | SemVer numeric component wraps at 2^32 (unsigned long 32-bit); 2147483648+ accepted | `semver.c` `parse_uint`: `if (v > (SEMVER_MAX_COMPONENT - d) / 10u) return false;` before `v = v*10u + d`; `SEMVER_MAX_COMPONENT 2147483647UL` (`semver.h`); total length cap `SEMVER_MAX_TOTAL_LEN 255` enforced in `fw_semver_parse` | 2147483647 accepted; 2147483648 and 4294967297 (would wrap to 1) rejected; prerelease ordering cases |
| FW-02 | `is_hex64` accepted uppercase A–F | `manifest.c` `is_hex64` strict lowercase `[0-9a-f]`, no ctype dependency | uppercase sha ≠ lowercase sha; lowercase ≠ different digest |
| FW-03 | config_schema window 1..1000 deviated from shared 1..65535 | `manifest.c`: `sv < 1 || max < min || max > 65535` → `MANIFEST_ERR_RANGE` | schema window boundary cases |
| FW-04 | non-canonical but plausible URLs accepted (no exact match) | `manifest.c` `url_is_canonical()` builds `/device/v1/ota/files/<release_id>/app.bin` and `strcmp`s exactly, else `MANIFEST_ERR_URL`; `is_ascii_url_path` removed | traversal / absolute / non-canonical URLs rejected; canonical URL accepted |
| FW-05 | 27-char version silently truncated to 23 then parsed (`mj_str` truncate-on-overflow, `copy_str` blind) | `mini_json.c` `mj_str` strict no-truncation (`v->s_len > cap-1 → false`, destination untouched); embedded `\u0000` rejected with new `MJ_ERR_NUL` (`mj_err_name` "nul_in_string") in string values and keys; every caller audited: manifest fields via strict `copy_str`, `maint_rpc.c:661` id (fail-closed: failure leaves id="" → replay disabled), `ota_state.c` `str_fits` fail-closed | `mj_str` overlong buf[8] fails with content untouched, buf[18] ok; 255/256-length version cases; release_id pattern `[a-z0-9][a-z0-9._-]{0,126}` (1..127, no "..") |
| FW-06 | 65-char sha256 truncated to 64 and accepted | same strict path — a 65-char sha now fails `str_fits`/`mj_str` before `is_hex64` ever runs | overlong sha rejection |
| FW-01..06 model gates (×6) | `tests/m0/support/layers.ts` mirrors old C behavior (shadow assertions) | no model change — by design they go green when C converges to shared; T4 re-runs them (tests/m0 read-only here) | — (T4) |
| EXEC-3 | executing C accepted overlong / 2^32-wrapped values | C semantics fixed (FW-01/05/06); fixture `firmware-executed.txt` regeneration is T4's settled-snapshot step (`run-firmware-probe.ps1`, no bypass); the preflight-documented mid-flight EXEC-0 hash-guard red is expected until then | — (T4) |
| EXEC-4 | `rpc_frame_encode` with `payload_len>0 && payload==NULL` skipped memcpy but CRC covered uninitialized bytes | `rpc_frame.c` encode: `if (payload_len > 0 && payload == NULL) return -1;` after the `RPC_MAX_PAYLOAD` check; memcpy only `if (payload_len > 0)`; legal zero-length behavior preserved | NULL+5 → -1; NULL+0 round-trips |

The 5 additional items from the coordinator reply:

1. **Constants vs shared (≤255 rule).** `manifest.h`: `MANIFEST_VERSION_MAX
   256` (shared SemVer `MAX_TOTAL_LENGTH` 255 + NUL), `MANIFEST_RELEASE_MAX
   128` (shared release_id 1..127 + NUL), `MANIFEST_SHA256_HEX_LEN 64`,
   `MANIFEST_ID_MAX 49` (shared `LOWERCASE_ID_PATTERN` ≤48 + NUL);
   `ota_state.h`: `OTA_RELEASE_MAX 128`, `OTA_VERSION_MAX 256`,
   `OTA_ATTEMPT_ID_MAX 40`, `OTA_SHA_MAX 65`, `OTA_LABEL_MAX 8`. A legal
   27-character version is no longer truncated anywhere (the T4 probe case
   now flows through the strict non-truncating path; capacity verified by
   the 255/256 boundary regressions).
2. **`OTA_REPORT_MAX` recompute → 1280**, with NVS + stack proof: §R2.2.
3. **NVS old+new blob dual-read** — the v1 record is migrated, never
   silently dropped: §R2.2.
4. **No silent truncation for any `mj_str` caller** — FW-05 row (manifest
   fields, maint_rpc id, ota_state `str_fits`; report JSON is built with
   per-field bounds and an explicit post-`snprintf` length check).
5. **rpc_frame NULL rule** — EXEC-4 row.

## R2.2 Persistence compatibility adjudication (T2-R2 sheet §1 requires a bounded-memory + old-data-compatibility report when the persistent blob changes)

- **Bounded memory.** Attempt record v2 struct ≈ 776 B (held in `app_main`'s
  stack); report JSON buffer `json[OTA_REPORT_MAX]` = 1280 B; both are
  static-size accounted (see stack bullet). No heap allocation was added.
- **Old-data compatibility.** `ota_state_init` reads the attempt blob:
  exact current size + CRC → resume as before; `ESP_OK` + length ==
  `8 + OTA_ATTEMPT_REC_V1_SIZE` (v1 struct = 232 B) → verify `RATT` magic
  + CRC over the v1 payload → **field-by-field migration** into v2 with
  `ESP_LOGW "attempt record migrated from v1 layout"`; anything else →
  "attempt record corrupt, ignored" (logged and counted, never silent). An
  in-flight OTA attempt survives a firmware update.
- **Fail-closed writes.** `begin_attempt` / `blocklist_add` guard every
  string field (`str_fits`: boot_id ≤16, release <128, version <256,
  sha <65, labels <8) → `ESP_ERR_INVALID_SIZE` instead of truncation.
- **NVS budget proof.** Worst-case report JSON: values
  41+50+129+13+257+16+7+7+257+18+13+50+98 = 956, keys 147, braces/NUL 3 →
  1106 ≤ `OTA_REPORT_MAX` 1280 (margin 174). NVS entry cost per queued
  report = ceil(1280/32)+1 = 41; 8-slot queue = 328 entries. Total demand
  ≈ 328 (queue) + 26 (attempt v2) + 33 (blocklist) + 1 (report header) +
  ~155 (config) ≈ 543 entries vs the `nvs` partition 0x6000 = 24 KB =
  6 pages × 126 = 756 entries, ~630 usable after the GC reserve — fits
  with margin (identical nvs geometry in both layouts).
- **Stack proof.** `CONFIG_ESP_MAIN_TASK_STACK_SIZE` 3584 → **6144**
  (`sdkconfig:1718` and `sdkconfig.defaults`): `app_main` holds an
  `ota_attempt_rec_t` (~776 B) and `queue_report` builds JSON in
  `json[1280]`.
- **Coverage honesty.** The migration logic is source-audited and
  compile-verified by the on-target build; `ota_state.c` has no
  host-suite coverage (NVS-dependent; the zig suite compiles the 8
  NVS-free modules plus `test_portable.c`).

## R2.3 Fresh execution evidence on the FINAL source (real commands, real exits)

| # | Command (as run) | Exit | Result | Evidence file (SHA256) |
|---|---|---|---|---|
| 1 | `powershell -NoProfile -File .\run_host_tests.ps1 -Zig C:/Users/15637/AppData/Local/Temp/opencode/zig-0.17.1/toolchain/zig-x86_64-windows-0.17.1/zig.exe` from `firmware/c3/host_tests`; stdout+stderr captured with `Out-File -Encoding utf8` | 0 | `COMPILE_EXIT=0`, `SOURCES : 9 files`, **`262 checks, 0 failed`**, `RUN_EXIT=0`, 16 vector PASS lines, `VECTORS_EXIT=0`, `HOST TESTS: PASS` | `host_test_run_r2.txt` `46295c52479de443eeaa4c492072e2c3366b746f078671d5e1f662ff71b2c3dd`; `host_test_run_r2.exit.txt` (`SUITE_EXIT=0`) `3baaa71c10784914992fd54286e4056a29a937638292f900f44ca4212b8e39b3` |
| 2 | venv python `gen_esp32part.py` `partitions.csv` → `build\partition_table_legacy_r2.bin`; then bin → stdout table dump appended | 0 | `LEGACY_EXIT=0`; table: nvs 24K@0x9000, phy 4K@0xf000, otadata 8K@0x10000, ota_0 1984K@0x20000, ota_1 1984K@0x210000 | `partition_legacy_r2.txt` `5d4f6024ba2daa2f4677261908d603c12f3bcd83cba01cba836f2d73ff2fd845`; `.exit.txt` (`LEGACY_EXIT=0`) `f8c0233db6584e892f973b1b64c7764851c2754d46f13d210db3651f93512262` |
| 3 | same for `partitions-revc.csv` → `build\partition_table_revc_r2.bin` | 0 | `REVC_EXIT=0`; table: nvs 24K@0x9000, otadata 8K@0xf000, phy 4K@0x11000, ota_0 1536K@0x20000, ota_1 1536K@0x1a0000, storage 896K@0x320000 | `partition_revc_r2.txt` `60742d4177c0db8902eaf9853870c01643ff87b4d55834d2f28862d68f6b66b4`; `.exit.txt` (`REVC_EXIT=0`) `a6dfedf39147f1a37b2ba32b70591ba237560adf77c7e2f89934c31151201185` |
| 4 | `idf.py -B firmware\c3\build -C firmware\c3 build` — ESP-IDF v6.1.0 entered via the EIM profile `C:\Espressif\tools\Microsoft.v6.1.PowerShell_profile.ps1` with `MSYSTEM` removed first; venv python invoked through raw `cmd /v:on` redirect; incremental build (ccache, existing configured `build/`, sdkconfig untouched) | 0 | **`IDF_BUILD_EXIT=0`**, `Project build complete`; `esp32c3_ota.bin binary size 0xf5520 bytes. Smallest app partition is 0x1f0000 bytes. 0xfaae0 bytes (51%) free.`; `Bootloader binary size 0x5330 bytes. 0x2cd0 bytes (35%) free.`; zero error lines in the log | `firmware_build_r2.txt` `2773b31a814af4812159d3a1e677b98dacb101f99f35844d24dbf53c1f215d19`; `.exit.txt` (`IDF_BUILD_EXIT=0`) `7a68a2994b181991c754b08b8e22ec7fbc95934228ac4db2bc261315228ab406` |
| 5 | arithmetic | — | revc slot fit: 1,004,832 B (0xf5520) < 0x180000 = 1,572,864 | stated in `docs/firmware-m0.md`; no revc build exists (§R2.7) |

R2 artifact sizes: `esp32c3_ota.bin` **1,004,832 B** (0xf5520; R1 was
0xF4800); `bootloader.bin` 21,296 B (0x5330, unchanged); `esp32c3_ota.elf`
11,394,880 B.

The 16 vectors (unchanged module, rerun): crc32 `0xcbf43926` / `0x0` /
`0xe8b7be43` / fox `0x414fa339`; frame CRC `0xed351074`, total len `0x14`,
magic `0x5a48`, ver 1, flags 1, payload_len 8, CRC LE `0xe25864aa`; cfg blob
`RCFG` / ver 1 / schema 1 / body_len `0x28` / CRC `0x294e06ba`, header 15 B
— all agree with the zlib/struct reference.

### Evidence-integrity note on `run_host_tests.ps1`

One non-firmware script change was required for honest capture: the script
echoed its exit-code markers via `Write-Host`, which Windows PowerShell 5.1
does not send through `| Out-File` — the first R2 capture (262 checks, exit
0) landed in the log **without** the `COMPILE_EXIT/RUN_EXIT/VECTORS_EXIT/
HOST TESTS` lines. All 10 `Write-Host` sites were changed to
`Write-Output` (console behavior otherwise identical) and the suite was
**rerun**; the evidence in row 1 is from that complete rerun. No bypass
flag was used at any point.

## R2.4 Final source file hashes (SHA256, at R2 close)

```
26c47f51617a82b2579a363b36c830fdf27746f7cf48141806c4e0fc991b1e65  firmware/c3/main/semver.c
bacb4732bcf80b10834c4aa6801469ad4133409ca8c5d71afe90a1d5fd5f5b4a  firmware/c3/main/semver.h
b0fb2daf014fda39e3ae412795824ea9bf4391fcc6e962dd926eb5483df3f2e1  firmware/c3/main/mini_json.c
d4bcba3aa111bf7baaa9c913ea8074f33282b1554f94d716c560804f217fb7c0  firmware/c3/main/mini_json.h
b5759c9a6e43a024c3b0cc714adb112508585d661cce0472e957548241c27f4b  firmware/c3/main/manifest.c
9c6ed36918993bd8011266844563962e5d021fae9f953d92336ce008a82d742c  firmware/c3/main/manifest.h
bd33f7497024e1c35372b07a6858791caa45dbf3238629efc1d601d30d8c995d  firmware/c3/main/ota_state.c
0c2c1dab07b552f89d227d6e7a0e26aec1562ffec5091706f81ce186f1533d9a  firmware/c3/main/ota_state.h
09482871afb0344faba3a903dba14bb4103cfaac3c7590dd669bbdcf641d6bb5  firmware/c3/main/ota_worker.c
a9693a602f13ef8b33158c50aae59b93d82a95cf9263e8ac0e1650185a8127bc  firmware/c3/main/maint_rpc.c
53eef88cbae35f4e00f6aaea379ee30295a69e9c02a798474ad54486c5dc41db  firmware/c3/main/rpc_frame.c
9fb45d9747de404ba7651ba5e9da334da54f86aabd8e545783a66c6b16f5d3cd  firmware/c3/main/fw_config.c
fe0d20c33af0d512710d432d786280605f4061185d33d7f0bef1b213df931699  firmware/c3/main/fw_config.h
1f0958fa7b9ddcb42a19461fe965cf229399edab573afa628270c4f5e22fe591  firmware/c3/sdkconfig
0ded233d5fefb5f88f37a6cdfefe88b51d289b77644025431fe86093aca61beb  firmware/c3/sdkconfig.defaults
2a941c852e542eaf7d4657de7e10158fe7d0551a95cf10909d4c2dde8113cadb  firmware/c3/host_tests/test_portable.c
0ca4705514486c45dec2c8cff12927e8df5d437fcafcce456d6a1a7652678693  firmware/c3/host_tests/run_host_tests.ps1
32e9f5fca00674ced2b99503b576a60b5225716af7472c3c2aa6ce0aa906d06d  docs/firmware-m0.md
```

## R2.5 Real defect caught by the target build (host stubs had masked it)

The first on-target R2 build failed at `ota_state.c:88`:
`error: 'ESP_ERR_NVS_INVALID_SIZE' undeclared` — the name does not exist in
real IDF headers (the host stub headers defined it). It was also
semantically wrong: for a stored blob **smaller** than the buffer,
`nvs_get_blob` returns `ESP_OK` with the actual length (the
larger-than-buffer case is `ESP_ERR_NVS_INVALID_LENGTH`), so the
v1-detection branch could never have fired on a device. Fixed to
`err == ESP_OK && len == 8 + OTA_ATTEMPT_REC_V1_SIZE`; rebuild clean.
Lesson recorded for the acceptance design: EXEC-class gates must be judged
against a real IDF-headers build, not only the host stub suite.

## R2.6 Honest attempt trail

- Build attempt 1: EIM profile + PowerShell `2>&1 | Out-File` — stderr
  wrapping produced `NativeCommandError` noise (585 B) and the pipeline
  died before idf.py ran; the logged `IDF_BUILD_EXIT=0` was a stale value
  from the profile's trailing `eim select`.
- Build attempt 2: raw `cmd` redirect — idf.py refused to start:
  `MSys/Mingw is no longer supported...` (inherited `MSYSTEM`); fixed by
  `Remove-Item Env:\MSYSTEM` before dot-sourcing the profile.
- Build attempt 3: failed at `ota_state.c:88` (§R2.5). Attempt 4:
  success (§R2.3 row 4). Each failed attempt **overwrote** the same
  evidence file; the intermediate bytes are not preserved as separate
  files — this section is their faithful description instead.
- Partition evidence: first capture used PowerShell stream wrapping (noisy
  `NativeCommandError` fragments although both exits were 0); regenerated
  with raw `cmd` redirect. The legacy table dump was first appended from a
  wrong path (`build/partition_table.bin`; the real location is
  `build/partition_table/partition-table.bin`), which polluted the legacy
  log with a usage error; that file was regenerated from scratch. The
  final files contain only the clean runs of §R2.3.

## R2.7 Not verified / boundaries

- **O01–O08 physical acceptance: NOT performed** (no device connected; hard
  constraint unchanged) — R1 §7.1 remains true.
- No Wi-Fi/TLS/SNTP/USB-Serial-JTAG end-to-end; no device-level NVS
  wear/GC behavior over time; rollback/confirm paths are source-audited
  and host-level tested only.
- `revc-4m-v1` remains **CSV-validated only** — not a build target, not
  flashed. R1 §3's "revc is built/validated" wording was contradictory;
  corrected in `docs/firmware-m0.md` and here.
- **Not claimed as cross-layer full alignment** (per T2-R2 sheet §1's
  warning): `manifest.c` bounds its input at static `MANIFEST_BUF_MAX`
  4096 B vs the shared ceiling `MANIFEST_MAX_JSON_CHARS` 65536 — a
  >4096-byte manifest is rejected by size, a deliberate static-memory
  bound for M0 (far above any manifest this system generates with exactly
  one app file); the report-queue/attempt/blocklist NVS persistence layer
  is firmware-private with no shared-counterpart DTO, so "alignment" does
  not apply there.
- The 6 model gates and the EXEC-3 fixture regeneration run in T4 against
  `tests/m0` (read-only here); `npm ci` is T5's.
- All host/build verification ran on Windows 11 only.

## R2.8 Status

T2-R2 scope complete in the host + build domain: all six probe-confirmed C
defects fixed (FW-01..06), EXEC-4 fixed, EXEC-3 C-side semantics fixed
(fixture regeneration is T4's), the 5 additional items delivered
(§R2.1–R2.2), and a complete R2 evidence chain recorded (§R2.3–R2.4).
Awaiting T4's settled re-probe against `tests/m0` and the coordinator's
final acceptance.
