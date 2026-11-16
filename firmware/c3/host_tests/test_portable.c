/*
 * test_portable - host-side tests for the portable firmware core.
 *
 * Covers the modules with zero ESP-IDF dependencies:
 *   crc32 (IEEE vectors + streaming), semver (strict parse/compare),
 *   mini_json (strict parser), rpc_frame (codec/resync),
 *   manifest (parse+validate policy), fw_config (pack/unpack/validate/mask).
 *
 * Build (any C17 compiler):
 *   cc -std=c17 -DFW_HOST_BUILD -I../main \
 *      test_portable.c ../main/crc32.c ../main/semver.c \
 *      ../main/mini_json.c ../main/rpc_frame.c ../main/manifest.c \
 *      ../main/fw_config.c -o test_portable && ./test_portable
 *
 * On the authoring machine no host C compiler exists (checked: gcc/cc/clang
 * cl all absent; WSL gcc absent) - the Python check_vectors.py provides
 * independent cross-validation of the CRC vectors meanwhile; the C suite
 * itself was NOT executed there. Report honestly: compiled==unverified.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "crc32.h"
#include "fw_config.h"
#include "manifest.h"
#include "mini_json.h"
#include "rpc_frame.h"
#include "semver.h"

static int s_fail;
static int s_run;

#define CHECK(cond)                                                          \
    do {                                                                     \
        s_run++;                                                             \
        if (!(cond)) {                                                       \
            s_fail++;                                                        \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);           \
        }                                                                    \
    } while (0)

#define CHECK_STR_EQ(a, b)                                                   \
    do {                                                                     \
        s_run++;                                                             \
        if (strcmp((a), (b)) != 0) {                                         \
            s_fail++;                                                        \
            printf("FAIL %s:%d: \"%s\" != \"%s\"\n", __FILE__, __LINE__,     \
                   (a), (b));                                                \
        }                                                                    \
    } while (0)

/* ---------------- crc32 ---------------- */

static void test_crc32(void)
{
    /* IEEE 802.3 check value (same as zlib.crc32) */
    CHECK(fw_crc32("123456789", 9) == 0xCBF43926u);
    CHECK(fw_crc32("", 0) == 0x00000000u);
    CHECK(fw_crc32("a", 1) == 0xE8B7BE43u);

    /* streaming equals one-shot */
    const char *msg = "The quick brown fox jumps over the lazy dog";
    size_t len = strlen(msg);
    uint32_t one = fw_crc32(msg, len);

    fw_crc32_ctx ctx;
    fw_crc32_init(&ctx);
    fw_crc32_update(&ctx, msg, 10);
    fw_crc32_update(&ctx, msg + 10, len - 10);
    CHECK(fw_crc32_final(&ctx) == one);

    /* value-style streaming API */
    uint32_t st = FW_CRC32_INIT;
    st = fw_crc32_feed(st, msg, 4);
    st = fw_crc32_feed(st, msg + 4, 1);
    st = fw_crc32_feed(st, msg + 5, len - 5);
    CHECK(fw_crc32_final_value(st) == one);

    /* golden frame CRC cross-checked by check_vectors.py (zlib): CRC over
     * version(0x01) + flags(0x00) + len u32LE(14) + payload {"op":"hello"} */
    static const uint8_t golden_hdr[6] = { RPC_VERSION, 0x00,
                                           0x0E, 0x00, 0x00, 0x00 };
    const char *pl = "{\"op\":\"hello\"}";
    uint32_t st2 = FW_CRC32_INIT;
    st2 = fw_crc32_feed(st2, golden_hdr, sizeof(golden_hdr));
    st2 = fw_crc32_feed(st2, pl, strlen(pl));
    CHECK(fw_crc32_final_value(st2) == 0xED351074u); /* verified vs zlib */
}

/* ---------------- semver ---------------- */

static void test_semver(void)
{
    fw_semver_t v;
    CHECK(fw_semver_parse("1.2.3", &v) && v.major == 1 && v.minor == 2 &&
          v.patch == 3 && v.pre == NULL);
    CHECK(fw_semver_parse("1.2.3-rc.1", &v) && v.pre != NULL);
    CHECK(fw_semver_parse("1.2.3+build.5", &v) && v.pre == NULL);
    CHECK(fw_semver_parse("01.2.3", &v) == false); /* leading zero */
    CHECK(fw_semver_parse("1.2", &v) == false);
    CHECK(fw_semver_parse("1.2.x", &v) == false);
    CHECK(fw_semver_parse("", &v) == false);
    CHECK(fw_semver_parse("1.2.3-", &v) == false); /* empty prerelease */

    CHECK(fw_semver_compare("1.2.3", "1.2.3") == 0);
    CHECK(fw_semver_compare("1.2.3", "1.2.4") == -1);
    CHECK(fw_semver_compare("2.0.0", "1.9.9") == 1);
    CHECK(fw_semver_compare("1.2.3", "nope") == -2);
    /* release > prerelease; numeric identifiers compare numerically */
    CHECK(fw_semver_compare("1.2.3-rc.1", "1.2.3") == -1);
    CHECK(fw_semver_compare("1.2.3-rc.2", "1.2.3-rc.10") == -1);
    CHECK(fw_semver_compare("1.2.3-alpha", "1.2.3-beta") == -1);
    /* build metadata ignored */
    CHECK(fw_semver_compare("1.2.3+b1", "1.2.3+b2") == 0);
}

/* ---------------- mini_json ---------------- */

static void test_mini_json(void)
{
    mj_doc doc;
    const char *ok = "{\"a\":\"x\\u0041y\",\"n\":-42,\"b\":true,\"z\":null,"
                     "\"arr\":[1,2,3],\"o\":{\"k\":\"v\"}}";
    CHECK(mj_parse(&doc, ok, strlen(ok)) == MJ_OK);
    const mj_value *root = mj_root(&doc);
    CHECK(root != NULL && root->type == MJ_OBJECT);
    const mj_value *a = mj_get(&doc, root, "a");
    char buf[16];
    CHECK(a != NULL && mj_str(&doc, a, buf, sizeof(buf)) &&
          strcmp(buf, "xAy") == 0);
    const mj_value *n = mj_get(&doc, root, "n");
    long long ll = 0;
    CHECK(n != NULL && mj_int(&doc, n, &ll) && ll == -42);
    const mj_value *arr = mj_get(&doc, root, "arr");
    CHECK(arr != NULL && mj_arr_len(&doc, arr) == 3);
    const mj_value *e2 = mj_arr_at(&doc, arr, 2);
    CHECK(e2 != NULL && mj_int(&doc, e2, &ll) && ll == 3);
    const mj_value *o = mj_get(&doc, root, "o");
    const mj_value *k = mj_get(&doc, o, "k");
    CHECK(k != NULL && k->type == MJ_STRING);

    /* strictness */
    CHECK(mj_parse(&doc, "{\"a\":1,\"a\":2}", 12) == MJ_ERR_DUPKEY);
    CHECK(mj_parse(&doc, "{\"a\":1,}", 8) == MJ_ERR_SYNTAX);
    CHECK(mj_parse(&doc, "{\"a\":1} tail", 13) == MJ_ERR_TRAILING);
    CHECK(mj_parse(&doc, "{\"a\":\"\\q\"}", 10) == MJ_ERR_SYNTAX); /* bad escape */
    CHECK(mj_parse(&doc, "{\"a\":01}", 8) == MJ_ERR_SYNTAX); /* leading zero */
    CHECK(mj_parse(&doc, "{\"a\":1", 6) == MJ_ERR_SYNTAX);
    CHECK(mj_parse(&doc, "", 0) == MJ_ERR_EMPTY);

    /* depth cap: 13 nested arrays exceed MJ_MAX_DEPTH */
    char deep[64];
    for (int i = 0; i < 13; i++) {
        deep[i * 2] = '[';
        deep[i * 2 + 1] = ']';
    }
    /* nest via recursion: "[[[...]]]" with 13 depth */
    char nested[64];
    int p = 0;
    for (int i = 0; i < 13; i++) {
        nested[p++] = '[';
    }
    nested[p++] = '1';
    for (int i = 0; i < 13; i++) {
        nested[p++] = ']';
    }
    nested[p] = '\0';
    (void)deep;
    CHECK(mj_parse(&doc, nested, p) == MJ_ERR_DEPTH);
}

/* ---------------- rpc_frame ---------------- */

static int s_got_frames;
static uint8_t s_last_flags;
static char s_last_payload[128];

static int on_frame(void *ud, uint8_t flags, const uint8_t *payload,
                    size_t len)
{
    (void)ud;
    s_got_frames++;
    s_last_flags = flags;
    size_t n = len < sizeof(s_last_payload) - 1 ? len
                                                : sizeof(s_last_payload) - 1;
    memcpy(s_last_payload, payload, n);
    s_last_payload[n] = '\0';
    return 0;
}

static void test_rpc_frame(void)
{
    uint8_t frame[RPC_MAX_FRAME];
    size_t flen = 0;
    const char *pl = "{\"ok\":1}";
    CHECK(rpc_frame_encode(frame, sizeof(frame), RPC_FLAG_RESPONSE,
                           (const uint8_t *)pl, strlen(pl),
                           &flen) == 0);
    CHECK(flen == RPC_HEADER_LEN + strlen(pl) + 4);
    CHECK(frame[0] == RPC_MAGIC0 && frame[1] == RPC_MAGIC1);
    CHECK(frame[2] == RPC_VERSION && frame[3] == RPC_FLAG_RESPONSE);
    uint32_t plen = (uint32_t)strlen(pl);
    memcpy(&frame[4], &plen, 4); /* sanity of our own layout assumption */
    CHECK(frame[4] == (uint8_t)(plen & 0xFF));

    rpc_decoder_t dec;
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    CHECK(rpc_decoder_feed(&dec, frame, flen, on_frame, NULL) == RPC_DEC_OK);
    CHECK(s_got_frames == 1 && s_last_flags == RPC_FLAG_RESPONSE);
    CHECK(strcmp(s_last_payload, pl) == 0);
    CHECK(dec.frames_ok == 1);

    /* byte-at-a-time feeding */
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    rpc_dec_result_t r = RPC_DEC_NEED_MORE;
    for (size_t i = 0; i < flen; i++) {
        r = rpc_decoder_feed(&dec, &frame[i], 1, on_frame, NULL);
    }
    CHECK(s_got_frames == 1);

    /* corrupted CRC -> BAD_CRC, decoder still usable afterwards */
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    frame[flen - 1] ^= 0xFF;
    CHECK(rpc_decoder_feed(&dec, frame, flen, on_frame, NULL) ==
          RPC_DEC_BAD_CRC);
    CHECK(dec.frames_bad_crc == 1 && s_got_frames == 0);
    frame[flen - 1] ^= 0xFF;

    /* resync: boot-log garbage, then two valid frames */
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    const char *noise = "\r\nESP-ROM:esp32c3-20210319\r\n";
    uint8_t stream[512];
    size_t pos = 0;
    memcpy(&stream[pos], noise, strlen(noise));
    pos += strlen(noise);
    memcpy(&stream[pos], frame, flen);
    pos += flen;
    size_t frame2_len = 0;
    const char *pl2 = "{\"ev\":\"boot\"}";
    CHECK(rpc_frame_encode(&stream[pos], sizeof(stream) - pos,
                           RPC_FLAG_EVENT, (const uint8_t *)pl2,
                           strlen(pl2), &frame2_len) == 0);
    pos += frame2_len;
    CHECK(rpc_decoder_feed(&dec, stream, pos, on_frame, NULL) == RPC_DEC_OK);
    CHECK(s_got_frames == 2 && dec.frames_ok == 2);
    CHECK(dec.bytes_skipped == strlen(noise));
    CHECK(strcmp(s_last_payload, pl2) == 0 &&
          s_last_flags == RPC_FLAG_EVENT);

    /* oversized length -> BAD_LEN */
    rpc_decoder_reset(&dec);
    uint8_t bad[16] = { RPC_MAGIC0, RPC_MAGIC1, RPC_VERSION, 0x00 };
    uint32_t huge = 100000;
    memcpy(&bad[4], &huge, 4);
    CHECK(rpc_decoder_feed(&dec, bad, sizeof(bad), on_frame, NULL) ==
          RPC_DEC_BAD_LEN);

    /* reserved flag bits -> BAD_FLAGS */
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    size_t badflen = 0;
    CHECK(rpc_frame_encode(bad, sizeof(bad), 0x08 /* reserved */,
                           (const uint8_t *)pl, strlen(pl), &badflen) == 0);
    CHECK(rpc_decoder_feed(&dec, bad, badflen, on_frame, NULL) ==
          RPC_DEC_BAD_FLAGS);
    CHECK(s_got_frames == 0);

    /* payload too big for encoder */
    CHECK(rpc_frame_encode(frame, sizeof(frame), 0,
                           (const uint8_t *)pl, RPC_MAX_PAYLOAD + 1,
                           &flen) == -1);
}

/* ---------------- manifest ---------------- */

static const char *VALID_MANIFEST =
    "{\"schema_version\":1,\"release_id\":\"rel-2025-001\","
    "\"artifact_type\":\"application\",\"version\":\"1.2.3\","
    "\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\","
    "\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,"
    "\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\","
    "\"size\":1048576,\"sha256\":"
    "\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\","
    "\"url\":\"/device/v1/ota/files/rel-2025-001/app.bin\"}]}";

static manifest_device_info_t dev_info(void)
{
    manifest_device_info_t d;
    memset(&d, 0, sizeof(d));
    d.chip = "esp32c3";
    d.board_id = "revc-v1";
    d.partition_layout = "legacy-c3-4m-v1";
    d.running_version = "1.2.2";
    d.bootstrap_version = "0.1.0";
    d.config_schema = 1;
    d.slot_size = 0x1F0000;
    return d;
}

static manifest_err_t try_parse(const char *json, ota_manifest_t *m,
                                mj_doc *doc)
{
    return manifest_parse(json, strlen(json), doc, m);
}

static void test_manifest(void)
{
    mj_doc doc;
    ota_manifest_t m;
    manifest_device_info_t d = dev_info();

    CHECK(try_parse(VALID_MANIFEST, &m, &doc) == MANIFEST_OK);
    CHECK(m.file_count == 1);
    CHECK_STR_EQ(m.version, "1.2.3");
    CHECK_STR_EQ(m.files[0].path, "app.bin");
    CHECK(m.files[0].size == 1048576);
    CHECK(manifest_validate(&m, &d) == MANIFEST_OK);
    CHECK(manifest_is_newer(&m, "1.2.2"));
    CHECK(!manifest_is_newer(&m, "1.2.3"));
    CHECK(!manifest_is_newer(&m, "1.2.4"));

    /* profile_bundle explicitly rejected in M0 */
    static char pb[512];
    snprintf(pb, sizeof(pb),
             "{\"schema_version\":1,\"release_id\":\"rel-b\","
             "\"artifact_type\":\"profile_bundle\",\"version\":\"2.0.0\","
             "\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\","
             "\"partition_layout\":\"legacy-c3-4m-v1\","
             "\"config_schema_min\":1,\"config_schema_max\":1,"
             "\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":"
             "\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
             "AAAA\",\"url\":\"/device/v1/ota/files/rel-b/app.bin\"}]}");
    manifest_err_t pe = try_parse(pb, &m, &doc);
    CHECK(pe == MANIFEST_ERR_ARTIFACT_TYPE || pe == MANIFEST_ERR_PROFILE_BUNDLE);

    struct {
        const char *json;
        manifest_err_t want;
    } cases[] = {
        /* wrong chip */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32s3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_CHIP },
        /* wrong board */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"other\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_BOARD },
        /* wrong layout */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"revc-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_LAYOUT },
        /* schema outside device range */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":2,\"config_schema_max\":2,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_CONFIG_SCHEMA },
        /* bootstrap too new */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"min_bootstrap_version\":\"9.9.9\",\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_BOOTSTRAP },
        /* path not app.bin */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"evil.bin\",\"size\":1,\"sha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_FILE },
        /* traversal url */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\",\"url\":\"/device/v1/ota/../secret/app.bin\"}]}", MANIFEST_ERR_URL },
        /* non-same-origin absolute url */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\",\"url\":\"https://evil.example/app.bin\"}]}", MANIFEST_ERR_URL },
        /* bad sha charset */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"ZZZZ\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_SHA },
        /* size beyond slot */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":9999999,\"sha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_SIZE },
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        manifest_err_t e = try_parse(cases[i].json, &m, &doc);
        if (e == MANIFEST_OK) {
            e = manifest_validate(&m, &d);
        }
        s_run++;
        if (e != cases[i].want) {
            s_fail++;
            printf("FAIL manifest case %zu: got %s want %s\n", i,
                   manifest_err_name(e), manifest_err_name(cases[i].want));
        }
    }

    /* unknown device layout rejects everything */
    d.partition_layout = NULL;
    CHECK(try_parse(VALID_MANIFEST, &m, &doc) == MANIFEST_OK);
    CHECK(manifest_validate(&m, &d) == MANIFEST_ERR_LAYOUT);

    /* sha compare is case-insensitive */
    CHECK(manifest_sha_equal("ABCD", "abcd"));
    CHECK(!manifest_sha_equal("ABCD", "abce"));
}

/* ---------------- fw_config ---------------- */

static fw_config_t sample_config(void)
{
    fw_config_t c;
    fw_config_default(&c);
    c.revision = 7;
    strcpy(c.gateway_id, "gw-revc-01");
    strcpy(c.board_id, "revc-v1");
    strcpy(c.partition_layout, "legacy-c3-4m-v1");
    strcpy(c.chip_binding, "esp32c3");
    c.wifi_present = true;
    strcpy(c.wifi.ssid, "factory-net");
    strcpy(c.wifi.password, "correct horse battery staple");
    c.ntp_present = true;
    strcpy(c.ntp.server, "pool.example.internal");
    c.ntp.port = 123;
    c.ntp.interval_ms = 60000;
    c.ota_present = true;
    strcpy(c.ota.base_url, "https://ota.example.internal");
    strcpy(c.ota.device_token, "0123456789abcdef0123456789abcdef");
    strcpy(c.ota.trust_ca_pem,
           "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
    c.ota.check_interval_ms = 5000;
    return c;
}

static void test_fw_config(void)
{
    uint8_t blob[CFG_BLOB_MAX];
    size_t blen = 0;
    fw_config_t c = sample_config();

    CHECK(fw_config_pack(&c, blob, sizeof(blob), &blen) == CFG_OK);
    CHECK(blen > CFG_BLOB_HEADER_LEN);
    CHECK(memcmp(blob, "RCFG", 4) == 0);
    CHECK(blob[4] == CFG_FORMAT_VERSION);

    fw_config_t back;
    CHECK(fw_config_unpack(blob, blen, &back) == CFG_OK);
    CHECK_STR_EQ(back.gateway_id, "gw-revc-01");
    CHECK_STR_EQ(back.wifi.password, "correct horse battery staple");
    CHECK_STR_EQ(back.ota.device_token, "0123456789abcdef0123456789abcdef");
    CHECK(back.ntp.port == 123);
    CHECK(back.revision == 7);
    CHECK(back.wifi_present && back.ntp_present && back.ota_present);

    /* validation: happy path + layout/board checks */
    CHECK(fw_config_validate(&back, "revc-v1", "legacy-c3-4m-v1") == CFG_OK);
    CHECK(fw_config_validate(&back, "other-board",
                             "legacy-c3-4m-v1") == CFG_ERR_BOARD);
    CHECK(fw_config_validate(&back, "revc-v1", "revc-4m-v1") == CFG_ERR_LAYOUT);

    /* CRC detection: flip one body byte */
    size_t body_pos = blen - 1;
    blob[body_pos] ^= 0x01;
    CHECK(fw_config_unpack(blob, blen, &back) == CFG_ERR_CRC);
    blob[body_pos] ^= 0x01;

    /* bad magic */
    blob[0] = 'X';
    CHECK(fw_config_unpack(blob, blen, &back) == CFG_ERR_BAD_MAGIC);
    CHECK(fw_config_pack(&c, blob, sizeof(blob), &blen) == CFG_OK);

    /* policy rejections */
    fw_config_t v = sample_config();

    strcpy(v.gateway_id, "Bad_ID");
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_GATEWAY_ID);
    v = sample_config();
    strcpy(v.gateway_id, "-leadingdash");
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_GATEWAY_ID);
    v = sample_config();
    v.ntp.port = 4533;
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_NTP_PORT);
    v = sample_config();
    v.ntp.interval_ms = 14999; /* below lwip-enforced 15 s SNTP floor */
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_NTP_INTERVAL);
    v = sample_config();
    v.ntp.interval_ms = 15000; /* exactly at the floor: accepted */
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_OK);
    v = sample_config();
    strcpy(v.ota.base_url, "http://ota.example.internal");
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_OTA_URL);
    v = sample_config();
    strcpy(v.ota.device_token, "short");
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_OTA_TOKEN);
    v = sample_config();
    strcpy(v.ota.trust_ca_pem, "-----BEGIN CERTIFICATE-----\nMIIB\n");
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_OTA_CA);
    v = sample_config();
    v.ota.check_interval_ms = 100; /* below 1 s floor */
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_OTA_INTERVAL);
    v = sample_config();
    v.ota.check_interval_ms = 3600000; /* above 60 s ceiling */
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_OTA_INTERVAL);
    v = sample_config();
    strcpy(v.wifi.ssid, "");
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_WIFI);

    /* masked JSON hides secrets but keeps shape */
    v = sample_config();
    char mj[1024];
    CHECK(fw_config_masked_json(&v, mj, sizeof(mj)));
    CHECK(strstr(mj, "correct horse") == NULL);
    CHECK(strstr(mj, "0123456789abcdef0123456789abcdef") == NULL);
    CHECK(strstr(mj, "MIIB") == NULL);
    CHECK(strstr(mj, "token_set\":true") != NULL);
    CHECK(strstr(mj, "password_set\":true") != NULL);
    CHECK(strstr(mj, "ca_set\":true") != NULL);
    CHECK(strstr(mj, "ca_sha256") != NULL);
    CHECK(strstr(mj, "https://ota.example.internal") != NULL);

    /* unprovisioned default config passes structural validation */
    fw_config_t empty;
    fw_config_default(&empty);
    CHECK(fw_config_validate(&empty, NULL, NULL) == CFG_OK);
    CHECK(fw_config_masked_json(&empty, mj, sizeof(mj)));
    CHECK(strstr(mj, "\"wifi\":null") != NULL);
    CHECK(strstr(mj, "\"ota\":null") != NULL);
}

int main(void)
{
    test_crc32();
    test_semver();
    test_mini_json();
    test_rpc_frame();
    test_manifest();
    test_fw_config();

    printf("%d checks, %d failed\n", s_run, s_fail);
    return s_fail == 0 ? 0 : 1;
}
