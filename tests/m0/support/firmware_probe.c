/*
 * t4 firmware manifest probe — T4 audit evidence (task task_8a2a41cf9fca).
 *
 * Calls the REAL firmware public APIs (manifest.h / semver.h / rpc_frame.h)
 * on the audit corpus inputs and prints one line per case:
 *   CASE <id> parse=<err_name> [validate=<err_name>] [newer=<0|1>] [stored_version=<v>]
 *
 * The output of an actual run of this file is saved as
 * tests/m0/support/firmware-executed.txt (golden fixture, WITH hash-gated
 * header lines). The Node test tests/m0/firmware-executed.test.ts compares
 * that executed output against the TypeScript firmware model, so the model
 * cannot drift from the C code.
 *
 * Regenerate the fixture with: powershell -File tests/m0/support/run-firmware-probe.ps1
 * (plain PowerShell, no ExecutionPolicy bypass; CC discovery: -Zig param,
 * $env:HOST_CC, or PATH zig->gcc->clang->cc).
 *
 * Compile (host, no ESP-IDF needed; writes ONLY to the OS temp dir, never the repo):
 *   <cc> -std=c17 -DFW_HOST_BUILD -Wall -Wextra -I <repo>/firmware/c3/main \
 *        firmware_probe.c manifest.c semver.c mini_json.c crc32.c rpc_frame.c -o test_probe.exe
 * Run: ./test_probe.exe
 */
#include <stdio.h>
#include <string.h>

#include "manifest.h"
#include "rpc_frame.h"
#include "semver.h"

static char json_buf[8192];
static mj_doc doc;

static void build_manifest(const char *release_id, const char *version, const char *chip,
                           const char *board, const char *layout, long long cmin, long long cmax,
                           const char *path, long long size, const char *sha, const char *url)
{
    snprintf(json_buf, sizeof(json_buf),
             "{\"schema_version\":1,\"release_id\":\"%s\",\"artifact_type\":\"application\","
             "\"version\":\"%s\",\"chip\":\"%s\",\"board_id\":\"%s\",\"partition_layout\":\"%s\","
             "\"config_schema_min\":%lld,\"config_schema_max\":%lld,"
             "\"min_bootstrap_version\":\"0.0.0\","
             "\"files\":[{\"path\":\"%s\",\"url\":\"%s\",\"size\":%lld,\"sha256\":\"%s\"}]}",
             release_id, version, chip, board, layout, cmin, cmax, path, url, size, sha);
}

static void run_case(const char *id, const manifest_device_info_t *dev, const char *running)
{
    ota_manifest_t m;
    manifest_err_t pe = manifest_parse(json_buf, strlen(json_buf), &doc, &m);
    printf("CASE %s parse=%s", id, manifest_err_name(pe));
    if (pe == MANIFEST_OK) {
        manifest_err_t ve = manifest_validate(&m, dev);
        printf(" validate=%s", manifest_err_name(ve));
        if (ve == MANIFEST_OK && running != NULL) {
            printf(" newer=%d stored_version=%s", manifest_is_newer(&m, running) ? 1 : 0, m.version);
        }
    }
    printf("\n");
}

int main(void)
{
    static char lower_sha[65]; /* exactly 64 chars, deterministic construction */
    static char upper_sha[65]; /* exactly 64 chars, uppercase hex digits */
    static char sha_65[66];   /* exactly 65 chars: rejected by strict length check (T2-R2) */
    /* R2 takeover: version-length boundary vs the shared semver max of 255
     * chars. MANIFEST_VERSION_MAX is now 256 bytes (255 content chars + NUL),
     * so a 255-char semver-shaped version is legal and must be stored EXACTLY;
     * 256 chars exceed the shared contract and must be rejected at parse time
     * (never truncated). Both strings are valid SemVer in shape so the length
     * cap — not the syntax — decides the verdict. */
    static char v255[256];
    static char v256[257];
    for (int i = 0; i < 64; i++) {
        lower_sha[i] = (i % 2) ? 'b' : 'a';
        upper_sha[i] = (i % 2) ? 'B' : 'A';
    }
    lower_sha[64] = upper_sha[64] = '\0';
    for (int i = 0; i < 65; i++) {
        sha_65[i] = 'a';
    }
    sha_65[65] = '\0';
    /* "1.0.0-" + N x 'a': 6 + 249 = 255 chars (shared boundary, accepted) and
     * 6 + 250 = 256 chars (one over the shared max, rejected). */
    memcpy(v255, "1.0.0-", 6);
    memset(v255 + 6, 'a', 249);
    v255[255] = '\0';
    memcpy(v256, "1.0.0-", 6);
    memset(v256 + 6, 'a', 250);
    v256[256] = '\0';
    const char *const LOWER_SHA = lower_sha;
    const char *const UPPER_SHA = upper_sha;
    const char *const SHA_65 = sha_65;

    const manifest_device_info_t legacy_dev = {
        "esp32c3", "revc-gw-1", "legacy-c3-4m-v1", "1.0.0", "0.0.0", 1, 0x1f0000u,
    };
    const manifest_device_info_t revc_dev = {
        "esp32c3", "revc-gw-1", "revc-4m-v1", "1.0.0", "0.0.0", 1, 0x180000u,
    };

    /* ---------------- baseline + capacity ---------------- */
    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-BASE-REVC", &revc_dev, "1.0.0");
    run_case("FW-BASE-LEGACY", &legacy_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 0x180000, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-SLOT-EXACT-REVC", &revc_dev, "1.0.0"); /* exact slot: accepted */

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 0x180001, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-SLOT-PLUS-ONE-REVC", &revc_dev, "1.0.0");
    run_case("FW-SLOT-PLUS-ONE-ON-LEGACY", &legacy_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "legacy-c3-4m-v1", 1, 1,
                   "app.bin", 0x1f0000, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-SLOT-EXACT-LEGACY", &legacy_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "legacy-c3-4m-v1", 1, 1,
                   "app.bin", 0x1f0001, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-SLOT-PLUS-ONE-LEGACY", &legacy_dev, "1.0.0"); /* parse-time 0x1F0000 cap */

    /* ---------------- identity / layout ---------------- */
    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c6", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-CHIP-ESP32C6", &revc_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc_gw.1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-BOARD-DOT", &revc_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "future-4m-v2", 1, 1,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-LAYOUT-UNKNOWN-FUTURE", &revc_dev, "1.0.0");

    /* ---------------- semver findings ---------------- */
    build_manifest("rel-a-1-0-0", "4294967296.0.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-SEMVER-WRAP-2P32", &revc_dev, "1.0.0");
    run_case("FW-SEMVER-WRAP-VS-ZERO", &revc_dev, "0.0.0");

    build_manifest("rel-a-1-0-0", "2147483648.0.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-SEMVER-2P31", &revc_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0-abcdefghijklmnopqrstuv", "esp32c3", "revc-gw-1",
                   "revc-4m-v1", 1, 1, "app.bin", 1024, LOWER_SHA,
                   "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-VERSION-27CHARS", &revc_dev, "1.0.0"); /* <=255: stored EXACTLY, never truncated */

    /* R2 takeover: shared semver length boundary 255/256. */
    build_manifest("rel-a-1-0-0", v255, "esp32c3", "revc-gw-1",
                   "revc-4m-v1", 1, 1, "app.bin", 1024, LOWER_SHA,
                   "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-VERSION-255CHARS", &revc_dev, "1.0.0"); /* exactly 255: legal, full preservation */

    build_manifest("rel-a-1-0-0", v256, "esp32c3", "revc-gw-1",
                   "revc-4m-v1", 1, 1, "app.bin", 1024, LOWER_SHA,
                   "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-VERSION-256CHARS", &revc_dev, "1.0.0"); /* 256 > shared max: parse-time reject */

    /* ---------------- sha256 findings ---------------- */
    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, UPPER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-SHA-UPPERCASE", &revc_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, SHA_65, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-SHA-65CHARS", &revc_dev, "1.0.0"); /* 65 > 64: strict reject, no truncation */

    /* ---------------- config schema findings ---------------- */
    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 0, 1,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-CONFIG-MIN-0", &revc_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 2000,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-CONFIG-MAX-2000", &revc_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 2, 2,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-CONFIG-GAP", &revc_dev, "1.0.0");

    /* ---------------- URL finding ---------------- */
    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, LOWER_SHA, "/some/other/path/app.bin");
    run_case("FW-URL-NON-CANONICAL", &revc_dev, "1.0.0");

    /* ---------------- profile_bundle / files ---------------- */
    snprintf(json_buf, sizeof(json_buf),
             "{\"schema_version\":1,\"release_id\":\"rel-a-1-0-0\",\"artifact_type\":\"profile_bundle\","
             "\"version\":\"1.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-gw-1\","
             "\"partition_layout\":\"revc-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,"
             "\"min_bootstrap_version\":\"0.0.0\","
             "\"files\":[{\"path\":\"app.bin\",\"url\":\"/device/v1/ota/files/rel-a-1-0-0/app.bin\","
             "\"size\":1024,\"sha256\":\"%s\"}]}",
             LOWER_SHA);
    run_case("FW-PROFILE-BUNDLE", &revc_dev, NULL);

    snprintf(json_buf, sizeof(json_buf),
             "{\"schema_version\":1,\"release_id\":\"rel-a-1-0-0\",\"artifact_type\":\"application\","
             "\"version\":\"1.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-gw-1\","
             "\"partition_layout\":\"revc-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,"
             "\"min_bootstrap_version\":\"0.0.0\","
             "\"files\":[{\"path\":\"app.bin\",\"url\":\"/device/v1/ota/files/rel-a-1-0-0/app.bin\","
             "\"size\":1024,\"sha256\":\"%s\"},"
             "{\"path\":\"x.bin\",\"url\":\"/device/v1/ota/files/rel-a-1-0-0/x.bin\","
             "\"size\":16,\"sha256\":\"%s\"}]}",
             LOWER_SHA, LOWER_SHA);
    run_case("FW-TWO-FILES", &revc_dev, NULL); /* validate: file_count must be 1 */

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "other.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-PATH-NOT-APP-BIN", &revc_dev, NULL);

    /* ---------------- bootstrap gate ---------------- */
    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    {
        manifest_device_info_t dev = revc_dev;
        dev.bootstrap_version = "0.0.1";
        /* manifest min_bootstrap_version 0.0.0 <= device 0.0.1: ok */
        run_case("FW-BOOTSTRAP-OK", &dev, "1.0.0");
    }

    /* ---------------- schema_version boundary (manifest.c parse-time == 1 gate) ---------------- */
    /* schema 0 and schema 2 must BOTH be rejected: shared contract + live entry reject
     * schema_version != 1 (corpus M-P04 / R-P03), C must converge, never accept. */
    snprintf(json_buf, sizeof(json_buf),
             "{\"schema_version\":0,\"release_id\":\"rel-a-1-0-0\",\"artifact_type\":\"application\","
             "\"version\":\"1.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-gw-1\","
             "\"partition_layout\":\"revc-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,"
             "\"min_bootstrap_version\":\"0.0.0\","
             "\"files\":[{\"path\":\"app.bin\",\"url\":\"/device/v1/ota/files/rel-a-1-0-0/app.bin\","
             "\"size\":1024,\"sha256\":\"%s\"}]}",
             LOWER_SHA);
    run_case("FW-SCHEMA-0", &revc_dev, NULL);

    snprintf(json_buf, sizeof(json_buf),
             "{\"schema_version\":2,\"release_id\":\"rel-a-1-0-0\",\"artifact_type\":\"application\","
             "\"version\":\"1.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-gw-1\","
             "\"partition_layout\":\"revc-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,"
             "\"min_bootstrap_version\":\"0.0.0\","
             "\"files\":[{\"path\":\"app.bin\",\"url\":\"/device/v1/ota/files/rel-a-1-0-0/app.bin\","
             "\"size\":1024,\"sha256\":\"%s\"}]}",
             LOWER_SHA);
    run_case("FW-SCHEMA-2", &revc_dev, NULL);

    /* ---------------- optional min_bootstrap_version absent ---------------- */
    /* manifest.c:149-158: key absent => has_min_bootstrap=false => validate skips the
     * bootstrap gate. Must stay accepted (optionality is a documented behavior). */
    snprintf(json_buf, sizeof(json_buf),
             "{\"schema_version\":1,\"release_id\":\"rel-a-1-0-0\",\"artifact_type\":\"application\","
             "\"version\":\"1.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-gw-1\","
             "\"partition_layout\":\"revc-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,"
             "\"files\":[{\"path\":\"app.bin\",\"url\":\"/device/v1/ota/files/rel-a-1-0-0/app.bin\","
             "\"size\":1024,\"sha256\":\"%s\"}]}",
             LOWER_SHA);
    run_case("FW-BOOTSTRAP-ABSENT", &revc_dev, "1.0.0");

    /* ---------------- semver accepted boundary: 2^31-1 ---------------- */
    /* The largest component the shared contract accepts (semver.ts MAX_NUMERIC_COMPONENT
     * 2147483647) must STAY accepted after the T4-FW-01 overflow fix. */
    build_manifest("rel-a-1-0-0", "2147483647.0.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 1,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-SEMVER-MAX-INT", &revc_dev, "1.0.0");

    /* ---------------- config cap boundary: 65535 / 65536 (T4-FW-03) ---------------- */
    /* Correct contract: max accepted up to 65535 (uint16 schema range), 65536 rejected.
     * Today C rejects both (>1000 cap); after the T4-FW-03 fix 65535 must be accepted. */
    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 65535,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-CONFIG-MAX-65535", &revc_dev, "1.0.0");

    build_manifest("rel-a-1-0-0", "1.1.0", "esp32c3", "revc-gw-1", "revc-4m-v1", 1, 65536,
                   "app.bin", 1024, LOWER_SHA, "/device/v1/ota/files/rel-a-1-0-0/app.bin");
    run_case("FW-CONFIG-MAX-65536", &revc_dev, "1.0.0");

    /* ---------------- rpc_frame defensive probe (T4-RPC-01) ---------------- */
    {
        unsigned char frame[64];
        memset(frame, 0xAA, sizeof(frame));
        size_t flen = 0;
        int rc = rpc_frame_encode(frame, sizeof(frame), 0x01, NULL, 8, &flen);
        /* len is u32LE at header offset 4 (magic 2 + ver 1 + flags 1). */
        printf("CASE FW-RPC-NULL-PAYLOAD rc=%d flen=%zu len_field=%u payload0=0x%02x\n", rc, flen,
               (unsigned)frame[4] | ((unsigned)frame[5] << 8) | ((unsigned)frame[6] << 16) |
                   ((unsigned)frame[7] << 24),
               (unsigned)frame[RPC_HEADER_LEN]);
    }

    printf("PROBE DONE\n");
    return 0;
}
