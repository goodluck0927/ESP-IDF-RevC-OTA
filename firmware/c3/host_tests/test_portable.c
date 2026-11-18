/*
 * test_portable - host-side tests for the portable firmware core.
 *
 * Covers the modules with zero ESP-IDF dependencies:
 *   crc32 (IEEE vectors + streaming), semver (strict parse/compare),
 *   mini_json (strict parser + mj_escape_str), rpc_frame (codec/resync),
 *   manifest (parse+validate policy), fw_config (pack/unpack/validate/mask/
 *   wrap_raw_json), ev_ring (bounded concurrent event ring), confirm_policy
 *   (confirmation decision matrix).
 *
 * Build (any C17 compiler) and run for real via run_host_tests.ps1, or:
 *   cc -std=c17 -DFW_HOST_BUILD -I../main \
 *      test_portable.c ../main/crc32.c ../main/semver.c \
 *      ../main/mini_json.c ../main/rpc_frame.c ../main/manifest.c \
 *      ../main/fw_config.c ../main/ev_ring.c ../main/confirm_policy.c \
 *      -o test_portable && ./test_portable
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "confirm_policy.h"
#include "crc32.h"
#include "ev_ring.h"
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

    /* T2-R2 #2: numeric components are capped at 2^31-1 (shared
     * MAX_NUMERIC_COMPONENT) BEFORE accumulation - the old unsigned long
     * accumulator wrapped 4294967297 -> 1 on 32-bit and accepted it */
    CHECK(fw_semver_parse("2147483647.0.0", &v));
    CHECK(fw_semver_parse("1.2147483647.0", &v));
    CHECK(fw_semver_parse("1.2.2147483647", &v));
    CHECK(!fw_semver_parse("2147483648.0.0", &v));
    CHECK(!fw_semver_parse("1.2.4294967296", &v));
    CHECK(!fw_semver_parse("1.2.4294967297", &v));
    /* leading-zero numeric prerelease identifiers stay invalid */
    CHECK(!fw_semver_parse("1.2.3-01", &v));
    CHECK(fw_semver_parse("1.2.3-0a", &v));

    /* T2-R2 #2: build metadata must contain only non-empty segments */
    CHECK(!fw_semver_parse("1.2.3+a..b", &v));
    CHECK(!fw_semver_parse("1.2.3+a.", &v));
    CHECK(!fw_semver_parse("1.2.3+.a", &v));
    CHECK(fw_semver_parse("1.2.3+ab-", &v));

    /* T2-R2 #2: total length cap 255 (shared MAX_TOTAL_LENGTH) */
    char big[300];
    memset(big, 'a', sizeof(big));
    memcpy(big, "1.2.3-", 6);
    big[255] = '\0'; /* 6 + 249 = 255 chars: legal */
    CHECK(fw_semver_parse(big, &v));
    big[255] = 'a';
    big[256] = '\0'; /* 256 chars: rejected, not truncated */
    CHECK(!fw_semver_parse(big, &v));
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

    /* T2-R2 #1: escaped U+0000 is rejected in values AND keys - every
     * string accessor is NUL-terminated, so an embedded NUL would change
     * what consumers read ("a\u0000b" used to parse and then read as "a") */
    CHECK(mj_parse(&doc, "{\"a\":\"x\\u0000y\"}",
                   strlen("{\"a\":\"x\\u0000y\"}")) == MJ_ERR_NUL);
    CHECK(mj_parse(&doc, "{\"a\\u0000b\":1}",
                   strlen("{\"a\\u0000b\":1}")) == MJ_ERR_NUL);

    /* T2-R2 #1: mj_str is strict - an over-length value fails with the
     * output buffer untouched instead of silently truncating */
    CHECK(mj_parse(&doc, "{\"a\":\"0123456789abcde\"}",
                   strlen("{\"a\":\"0123456789abcde\"}")) == MJ_OK);
    const mj_value *over = mj_get(&doc, mj_root(&doc), "a");
    char small[8];
    memset(small, 'Q', sizeof(small));
    CHECK(over != NULL && !mj_str(&doc, over, small, sizeof(small)));
    CHECK(small[0] == 'Q'); /* untouched by the failed copy */
    char fits[18];
    CHECK(mj_str(&doc, over, fits, sizeof(fits)));
    CHECK_STR_EQ(fits, "0123456789abcde");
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
    CHECK(r == RPC_DEC_OK);
    CHECK(s_got_frames == 1);

    /* corrupted CRC -> BAD_CRC, decoder still usable afterwards */
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    frame[flen - 1] ^= 0xFF;
    CHECK(rpc_decoder_feed(&dec, frame, flen, on_frame, NULL) ==
          RPC_DEC_BAD_CRC);
    CHECK(dec.frames_bad_crc == 1 && s_got_frames == 0);
    frame[flen - 1] ^= 0xFF;

    /* zero-length payload frame round-trip (plen=0 skips straight to CRC) */
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    uint8_t eframe[64];
    size_t empty_flen = 0;
    CHECK(rpc_frame_encode(eframe, sizeof(eframe), RPC_FLAG_RESPONSE,
                           (const uint8_t *)"", 0, &empty_flen) == 0);
    CHECK(empty_flen == RPC_FRAME_OVERHEAD);
    CHECK(rpc_decoder_feed(&dec, eframe, empty_flen, on_frame, NULL) ==
          RPC_DEC_OK);
    CHECK(s_got_frames == 1 && s_last_payload[0] == '\0');
    CHECK(dec.frames_ok == 1);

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

    /* bad-CRC frame followed by a valid frame in ONE feed: BAD_CRC is the
     * first notable result and the decoder still resyncs and delivers */
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    static uint8_t two[2 * RPC_MAX_FRAME];
    size_t corrupt_len = 0;
    CHECK(rpc_frame_encode(two, sizeof(two), RPC_FLAG_RESPONSE,
                           (const uint8_t *)pl, strlen(pl), &corrupt_len) == 0);
    two[corrupt_len - 1] ^= 0xFF; /* corrupt the first frame's CRC */
    size_t good_len = 0;
    CHECK(rpc_frame_encode(&two[corrupt_len], sizeof(two) - corrupt_len,
                           RPC_FLAG_EVENT, (const uint8_t *)pl2,
                           strlen(pl2), &good_len) == 0);
    CHECK(rpc_decoder_feed(&dec, two, corrupt_len + good_len, on_frame, NULL) ==
          RPC_DEC_BAD_CRC);
    CHECK(s_got_frames == 1 && dec.frames_ok == 1 &&
          dec.frames_bad_crc == 1);

    /* oversized length -> BAD_LEN */
    rpc_decoder_reset(&dec);
    uint8_t bad[16] = { RPC_MAGIC0, RPC_MAGIC1, RPC_VERSION, 0x00 };
    uint32_t huge = 100000;
    memcpy(&bad[4], &huge, 4);
    CHECK(rpc_decoder_feed(&dec, bad, sizeof(bad), on_frame, NULL) ==
          RPC_DEC_BAD_LEN);

    /* reserved flag bits: encoder refuses them (design §15.2 "其余必须0"),
     * decoder must still reject a hand-built frame that carries one */
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    uint8_t badflags[64];
    size_t badflen = 0;
    CHECK(rpc_frame_encode(badflags, sizeof(badflags), 0x08 /* reserved */,
                           (const uint8_t *)pl, strlen(pl), &badflen) == -1);
    CHECK(rpc_frame_encode(badflags, sizeof(badflags), 0,
                           (const uint8_t *)pl, strlen(pl), &badflen) == 0);
    badflags[3] |= 0x08; /* decoder checks flags before CRC, stale CRC is ok */
    CHECK(rpc_decoder_feed(&dec, badflags, badflen, on_frame, NULL) ==
          RPC_DEC_BAD_FLAGS);
    CHECK(s_got_frames == 0);

    /* payload too big for encoder */
    CHECK(rpc_frame_encode(frame, sizeof(frame), 0,
                           (const uint8_t *)pl, RPC_MAX_PAYLOAD + 1,
                           &flen) == -1);

    /* T2-R2 #4 (EXEC-4): NULL payload with a non-zero length is an explicit
     * encoder error - the old path skipped the memcpy but still CRCed
     * payload_len bytes of uninitialized memory */
    CHECK(rpc_frame_encode(frame, sizeof(frame), RPC_FLAG_RESPONSE, NULL, 5,
                           &flen) == -1);
    /* NULL with length 0 stays legal and round-trips as an empty frame */
    size_t nulllen = 0;
    CHECK(rpc_frame_encode(eframe, sizeof(eframe), RPC_FLAG_RESPONSE, NULL, 0,
                           &nulllen) == 0);
    rpc_decoder_reset(&dec);
    s_got_frames = 0;
    CHECK(rpc_decoder_feed(&dec, eframe, nulllen, on_frame, NULL) ==
          RPC_DEC_OK);
    CHECK(s_got_frames == 1 && s_last_payload[0] == '\0');
}

/* ---------------- manifest ---------------- */

static const char *VALID_MANIFEST =
    "{\"schema_version\":1,\"release_id\":\"rel-2025-001\","
    "\"artifact_type\":\"application\",\"version\":\"1.2.3\","
    "\"min_bootstrap_version\":\"0.1.0\","
    "\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\","
    "\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,"
    "\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\","
    "\"size\":1048576,\"sha256\":"
    "\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\","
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

/* Assemble a manifest JSON for boundary cases; minbs==NULL omits the
 * min_bootstrap_version field entirely. Returns 0 on truncation. */
static size_t mk_manifest(char *out, size_t cap, const char *release_id,
                          const char *version, const char *minbs,
                          long long schema_version, long long cmin,
                          long long cmax, const char *sha, const char *url)
{
    char head[512];
    int n = snprintf(head, sizeof(head),
                     "{\"schema_version\":%lld,\"release_id\":\"%s\","
                     "\"artifact_type\":\"application\",\"version\":\"%s\",",
                     schema_version, release_id, version);
    if (n < 0 || (size_t)n >= sizeof(head)) {
        return 0;
    }
    size_t pos = (size_t)n;
    if (minbs != NULL) {
        n = snprintf(&head[pos], sizeof(head) - pos,
                     "\"min_bootstrap_version\":\"%s\",", minbs);
        if (n < 0 || (size_t)n >= sizeof(head) - pos) {
            return 0;
        }
        pos += (size_t)n;
    }
    n = snprintf(out, cap,
                 "%s"
                 "\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\","
                 "\"partition_layout\":\"legacy-c3-4m-v1\","
                 "\"config_schema_min\":%lld,\"config_schema_max\":%lld,"
                 "\"files\":[{\"path\":\"app.bin\",\"size\":1,"
                 "\"sha256\":\"%s\",\"url\":\"%s\"}]}",
                 head, cmin, cmax, sha, url);
    if (n < 0 || (size_t)n >= cap) {
        return 0;
    }
    return (size_t)n;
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

    /* Device HTTP responses wrap payloads in {"data":...,"request_id":...}.
     * Accept only an object data envelope; malformed envelopes still fail at
     * schema_version rather than being interpreted as manifests. */
    static char envelope[1024];
    int envelope_len = snprintf(envelope, sizeof(envelope),
                                "{\"data\":%s,\"request_id\":\"req-1\"}",
                                VALID_MANIFEST);
    CHECK(envelope_len > 0 && (size_t)envelope_len < sizeof(envelope));
    CHECK(try_parse(envelope, &m, &doc) == MANIFEST_OK);
    CHECK_STR_EQ(m.release_id, "rel-2025-001");
    CHECK(try_parse("{\"data\":\"broken\",\"request_id\":\"req-2\"}",
                    &m, &doc) == MANIFEST_ERR_SCHEMA_VERSION);
    CHECK(try_parse("{\"request_id\":\"req-3\"}", &m, &doc) ==
          MANIFEST_ERR_SCHEMA_VERSION);

    /* profile_bundle explicitly rejected in M0 */
    static char pb[512];
    snprintf(pb, sizeof(pb),
             "{\"schema_version\":1,\"release_id\":\"rel-b\","
             "\"artifact_type\":\"profile_bundle\",\"version\":\"2.0.0\","
             "\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\","
             "\"partition_layout\":\"legacy-c3-4m-v1\","
             "\"config_schema_min\":1,\"config_schema_max\":1,"
             "\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":"
             "\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
             "AAAA\",\"url\":\"/device/v1/ota/files/rel-b/app.bin\"}]}");
    manifest_err_t pe = try_parse(pb, &m, &doc);
    CHECK(pe == MANIFEST_ERR_ARTIFACT_TYPE || pe == MANIFEST_ERR_PROFILE_BUNDLE);

    struct {
        const char *json;
        manifest_err_t want;
    } cases[] = {
        /* wrong chip */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32s3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_CHIP },
        /* wrong board */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"other\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_BOARD },
        /* wrong layout */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"revc-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_LAYOUT },
        /* schema outside device range */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":2,\"config_schema_max\":2,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_CONFIG_SCHEMA },
        /* bootstrap too new */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"min_bootstrap_version\":\"9.9.9\",\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_BOOTSTRAP },
        /* path not app.bin */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"evil.bin\",\"size\":1,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_FILE },
        /* traversal url */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/../secret/app.bin\"}]}", MANIFEST_ERR_URL },
        /* non-same-origin absolute url */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"https://evil.example/app.bin\"}]}", MANIFEST_ERR_URL },
        /* bad sha charset */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"ZZZZ\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_SHA },
        /* size beyond slot */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":9999999,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_SIZE },
        /* size exactly at the slot boundary: accepted */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":2031616,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_OK },
        /* zero-size artifact rejected */
        { "{\"schema_version\":1,\"release_id\":\"r\",\"artifact_type\":\"application\",\"version\":\"9.0.0\",\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"config_schema_min\":1,\"config_schema_max\":1,\"files\":[{\"path\":\"app.bin\",\"size\":0,\"sha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"url\":\"/device/v1/ota/files/r/app.bin\"}]}", MANIFEST_ERR_SIZE },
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
    d.partition_layout = "legacy-c3-4m-v1"; /* restore for the cases below */

    /* sha compare is plain equality over strict lowercase hex64
     * (uppercase is rejected at parse upstream, never normalized) */
    const char *sha_lower = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                            "aaaaaaaaaaaaaaaaaaaaaaaa";
    const char *sha_other = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                            "aaaaaaaaaaaaaaaaaaaaaaab";
    CHECK(!manifest_sha_equal(sha_lower, sha_other));
    /* not hex64-shaped inputs compare unequal */
    CHECK(!manifest_sha_equal(sha_lower, "ABCD"));
    CHECK(!manifest_sha_equal("ABCD", "ABCD"));

    /* ---- T2-R2 #3: shared-contract boundary regressions ---- */
    static char mb[1600];
    static const char *SHA64 =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    static const char *SHA64_UPPER =
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    manifest_device_info_t dhi = dev_info();
    dhi.config_schema = 65535;

    /* release_id at the 127-char shared maximum with the matching
     * canonical url: accepted end to end */
    char rel127[128];
    memset(rel127, '0', sizeof(rel127) - 1);
    rel127[126] = '1';
    rel127[127] = '\0';
    char url_canon[192];
    CHECK(snprintf(url_canon, sizeof(url_canon),
                   "/device/v1/ota/files/%s/app.bin", rel127) > 0);
    CHECK(mk_manifest(mb, sizeof(mb), rel127, "1.2.3", "0.1.0", 1, 1, 1,
                      SHA64, url_canon) > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_OK);
    CHECK(manifest_validate(&m, &d) == MANIFEST_OK);

    /* one over the maximum: rejected, not truncated */
    char rel128[129];
    memcpy(rel128, rel127, 127);
    rel128[127] = '2';
    rel128[128] = '\0';
    CHECK(mk_manifest(mb, sizeof(mb), rel128, "1.2.3", "0.1.0", 1, 1, 1,
                      SHA64, "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_FIELD);

    /* release_id charset per shared RELEASE_ID_PATTERN */
    CHECK(mk_manifest(mb, sizeof(mb), "R100", "1.2.3", "0.1.0", 1, 1, 1,
                      SHA64, "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_FIELD);
    CHECK(mk_manifest(mb, sizeof(mb), "r..x", "1.2.3", "0.1.0", 1, 1, 1,
                      SHA64, "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_FIELD);
    CHECK(mk_manifest(mb, sizeof(mb), ".hidden", "1.2.3", "0.1.0", 1, 1, 1,
                      SHA64, "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_FIELD);

    /* schema_version compared BEFORE narrowing: 2^32+1 must not wrap to 1 */
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "0.1.0", 4294967297LL, 1,
                      1, SHA64, "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_SCHEMA_VERSION);
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "0.1.0", 2, 1, 1, SHA64,
                      "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_SCHEMA_VERSION);

    /* config schema range is 1..65535 (shared CONFIG_SCHEMA limits) */
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "0.1.0", 1, 65535, 65535,
                      SHA64, "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_OK);
    CHECK(manifest_validate(&m, &dhi) == MANIFEST_OK);
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "0.1.0", 1, 1, 65536,
                      SHA64, "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_RANGE);
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "0.1.0", 1, 0, 1, SHA64,
                      "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_RANGE);

    /* min_bootstrap_version is required and must be valid SemVer */
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", NULL, 1, 1, 1, SHA64,
                      "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_FIELD);
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "", 1, 1, 1, SHA64,
                      "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_FIELD);
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "abc", 1, 1, 1, SHA64,
                      "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_VERSION);

    /* url must equal the canonical form for the manifest's release_id */
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "0.1.0", 1, 1, 1, SHA64,
                      "/device/v1/ota/files/other-release/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_OK);
    CHECK(manifest_validate(&m, &d) == MANIFEST_ERR_URL);

    /* sha: 65 chars and uppercase are both rejected at parse */
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "0.1.0", 1, 1, 1,
                      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                      "aaaaaaaaaaaaaaaaa", /* 65 chars */
                      "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_SHA);
    CHECK(mk_manifest(mb, sizeof(mb), "r", "1.2.3", "0.1.0", 1, 1, 1,
                      SHA64_UPPER, "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_SHA);

    /* version: 255-char SemVer accepted; 256 chars rejected, not truncated */
    char ver255[256];
    memset(ver255, 'a', sizeof(ver255));
    memcpy(ver255, "1.2.3-", 6);
    ver255[255] = '\0';
    CHECK(mk_manifest(mb, sizeof(mb), "r", ver255, "0.1.0", 1, 1, 1, SHA64,
                      "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_OK);
    CHECK(manifest_validate(&m, &d) == MANIFEST_OK);
    char ver256[257];
    memset(ver256, 'a', sizeof(ver256));
    memcpy(ver256, "1.2.3-", 6);
    ver256[256] = '\0';
    CHECK(mk_manifest(mb, sizeof(mb), "r", ver256, "0.1.0", 1, 1, 1, SHA64,
                      "/device/v1/ota/files/r/app.bin") > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_FIELD);

    /* files[] with two entries: shared allows exactly one */
    CHECK(snprintf(mb, sizeof(mb),
                   "{\"schema_version\":1,\"release_id\":\"r\","
                   "\"artifact_type\":\"application\",\"version\":\"1.2.3\","
                   "\"min_bootstrap_version\":\"0.1.0\",\"chip\":\"esp32c3\","
                   "\"board_id\":\"revc-v1\",\"partition_layout\":"
                   "\"legacy-c3-4m-v1\",\"config_schema_min\":1,"
                   "\"config_schema_max\":1,\"files\":["
                   "{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"%s\","
                   "\"url\":\"/device/v1/ota/files/r/app.bin\"},"
                   "{\"path\":\"app.bin\",\"size\":1,\"sha256\":\"%s\","
                   "\"url\":\"/device/v1/ota/files/r/app.bin\"}]}",
                   SHA64, SHA64) > 0);
    CHECK(try_parse(mb, &m, &doc) == MANIFEST_ERR_FILE);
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

static void test_optional_mqtt_config(void)
{
    uint8_t blob[CFG_BLOB_MAX];
    char masked[1024];
    size_t size;
    fw_config_t back;
    fw_config_t cfg = sample_config();
    CHECK(fw_config_pack(&cfg, blob, sizeof blob, &size) == CFG_OK);
    CHECK(fw_config_unpack(blob, size, &back) == CFG_OK && !back.mqtt_present);
    cfg.mqtt_present = true;
    strcpy(cfg.mqtt.host, "broker.example.internal");
    strcpy(cfg.mqtt.root, "site-a/revc");
    strcpy(cfg.mqtt.username, "fixture-login");
    strcpy(cfg.mqtt.password, "fixture-secret");
    cfg.mqtt.port = 8883;
    CHECK(fw_config_validate(&cfg, NULL, NULL) == CFG_ERR_MQTT);
    cfg.mqtt.use_ota_ca = true;
    CHECK(fw_config_validate(&cfg, NULL, NULL) == CFG_OK);
    CHECK(fw_config_pack(&cfg, blob, sizeof blob, &size) == CFG_OK);
    CHECK(fw_config_unpack(blob, size, &back) == CFG_OK);
    CHECK(back.mqtt_present && back.mqtt.use_ota_ca && back.mqtt.port == 8883);
    CHECK_STR_EQ(back.mqtt.host, cfg.mqtt.host);
    CHECK_STR_EQ(back.mqtt.root, cfg.mqtt.root);
    CHECK_STR_EQ(back.mqtt.username, cfg.mqtt.username);
    CHECK_STR_EQ(back.mqtt.password, cfg.mqtt.password);
    CHECK(fw_config_masked_json(&back, masked, sizeof masked));
    CHECK(strstr(masked, "fixture-login") == NULL && strstr(masked, "fixture-secret") == NULL);
    CHECK(strstr(masked, "broker.example.internal") == NULL);
    back.ota_present = false;
    CHECK(fw_config_validate(&back, NULL, NULL) == CFG_ERR_MQTT);
    back.mqtt.use_ota_ca = false;
    strcpy(back.mqtt.trust_ca_pem, cfg.ota.trust_ca_pem);
    CHECK(fw_config_validate(&back, NULL, NULL) == CFG_OK);
    CHECK(fw_config_pack(&back, blob, sizeof blob, &size) == CFG_OK);
    CHECK(fw_config_unpack(blob, size, &cfg) == CFG_OK);
    CHECK(cfg.mqtt_present && !cfg.mqtt.use_ota_ca);
    CHECK_STR_EQ(cfg.mqtt.trust_ca_pem, back.mqtt.trust_ca_pem);
    strcpy(cfg.mqtt.root, "site/+/#");
    CHECK(fw_config_validate(&cfg, NULL, NULL) == CFG_ERR_MQTT);
    strcpy(cfg.mqtt.root, "site//revc");
    CHECK(fw_config_validate(&cfg, NULL, NULL) == CFG_ERR_MQTT);
    strcpy(cfg.mqtt.root, "site/revc");
    strcpy(cfg.mqtt.host, "mqtt://host");
    CHECK(fw_config_validate(&cfg, NULL, NULL) == CFG_ERR_MQTT);
    cfg = back;
    cfg.wifi_present = false;
    CHECK(fw_config_validate(&cfg, NULL, NULL) == CFG_ERR_MQTT);
    cfg = back;
    cfg.ntp_present = false;
    CHECK(fw_config_validate(&cfg, NULL, NULL) == CFG_ERR_MQTT);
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
    v.ntp.interval_ms = 86400000; /* exactly at the 24 h ceiling: accepted */
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_OK);
    v = sample_config();
    v.ntp.interval_ms = 86400001; /* above the 24 h ceiling */
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_NTP_INTERVAL);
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

    /* partially provisioned config is NOT factory state: empty gateway_id
     * with any section present must still be rejected */
    fw_config_t partial = empty;
    partial.wifi_present = true;
    strcpy(partial.wifi.ssid, "factory-net");
    CHECK(fw_config_validate(&partial, NULL, NULL) == CFG_ERR_GATEWAY_ID);
    /* on-device identity binding: even the factory default can never pass
     * the real board/layout expectation, so it cannot be committed on-device */
    CHECK(fw_config_validate(&empty, "revc-v1", NULL) == CFG_ERR_BOARD);
    CHECK(fw_config_validate(&empty, NULL, "legacy-c3-4m-v1") ==
          CFG_ERR_LAYOUT);

    /* T2-R1 #1 regression: only the true unconfigured template may take the
     * factory early-exit. Mutating any identity field (revision, chip
     * binding) must fall through to full validation and fail instead of
     * silently validating as factory state (coordinator repro:
     * revision=999 + chip=esp8266 used to validate=ok) */
    fw_config_t notfactory = empty;
    notfactory.revision = 999;
    strcpy(notfactory.chip_binding, "esp8266");
    CHECK(fw_config_validate(&notfactory, NULL, NULL) == CFG_ERR_GATEWAY_ID);
    notfactory = empty;
    strcpy(notfactory.chip_binding, "esp8266");
    CHECK(fw_config_validate(&notfactory, NULL, NULL) == CFG_ERR_GATEWAY_ID);
    /* a wrong chip binding on an otherwise complete config is a mismatch */
    v = sample_config();
    strcpy(v.chip_binding, "esp8266");
    CHECK(fw_config_validate(&v, NULL, NULL) == CFG_ERR_CHIP);

    /* T2-R1 #2 regression: interval values outside uint32_t are rejected
     * BEFORE narrowing - 4294982296 wraps to exactly 15000 (the NTP floor)
     * under a uint32_t cast, which used to validate=ok */
    const char *wrap_ntp =
        "{\"schema_version\":1,\"gateway_id\":\"\",\"board_id\":\"\","
        "\"partition_layout\":\"\",\"chip_binding\":\"\",\"revision\":0,"
        "\"ntp\":{\"server\":\"pool.example.internal\",\"port\":123,"
        "\"interval_ms\":4294982296}}";
    CHECK(fw_config_wrap_raw_json(wrap_ntp, strlen(wrap_ntp), blob,
                                  sizeof(blob), &blen) == CFG_OK);
    CHECK(fw_config_unpack(blob, blen, &back) == CFG_ERR_NTP_INTERVAL);
    const char *wrap_ota =
        "{\"schema_version\":1,\"gateway_id\":\"\",\"board_id\":\"\","
        "\"partition_layout\":\"\",\"chip_binding\":\"\",\"revision\":0,"
        "\"ota\":{\"base_url\":\"https://ota.example.internal\","
        "\"device_token\":\"0123456789abcdef0123456789abcdef\","
        "\"trust_ca_pem\":\"-----BEGIN CERTIFICATE-----\\nMIIB\\n"
        "-----END CERTIFICATE-----\\n\","
        "\"check_interval_ms\":4294967296}}";
    CHECK(fw_config_wrap_raw_json(wrap_ota, strlen(wrap_ota), blob,
                                  sizeof(blob), &blen) == CFG_OK);
    CHECK(fw_config_unpack(blob, blen, &back) == CFG_ERR_OTA_INTERVAL);
    const char *neg_ntp =
        "{\"schema_version\":1,\"gateway_id\":\"\",\"board_id\":\"\","
        "\"partition_layout\":\"\",\"chip_binding\":\"\",\"revision\":0,"
        "\"ntp\":{\"server\":\"pool.example.internal\",\"port\":123,"
        "\"interval_ms\":-15000}}";
    CHECK(fw_config_wrap_raw_json(neg_ntp, strlen(neg_ntp), blob,
                                  sizeof(blob), &blen) == CFG_OK);
    CHECK(fw_config_unpack(blob, blen, &back) == CFG_ERR_NTP_INTERVAL);

    /* T2-R1 #3 regression: masked JSON must stay parseable when external
     * strings carry quotes/backslashes (the coordinator repro queued a
     * legal quoted SSID and got unparseable output), and values must
     * survive the blob round-trip unharmed */
    mj_doc mjdoc;
    v = sample_config();
    strcpy(v.wifi.ssid, "quote\"and\\slash");
    CHECK(fw_config_pack(&v, blob, sizeof(blob), &blen) == CFG_OK);
    CHECK(fw_config_unpack(blob, blen, &back) == CFG_OK);
    CHECK_STR_EQ(back.wifi.ssid, "quote\"and\\slash");
    CHECK(fw_config_masked_json(&back, mj, sizeof(mj)));
    CHECK(mj_parse(&mjdoc, mj, strlen(mj)) == MJ_OK);
    CHECK(strstr(mj, "quote\\\"and\\\\slash") != NULL);
}

/* ---------------- ev_ring (T2-R1 #5) ---------------- */

/* counter lock: proves the bounded-critical-section contract holds without
 * any real RTOS (host suite is single-threaded; the callbacks model what
 * portENTER_CRITICAL/exit wrap on target) */
static int s_lock_depth;
static void lock_enter(void *arg)
{
    (void)arg;
    s_lock_depth++;
}

static void lock_exit(void *arg)
{
    (void)arg;
    s_lock_depth--;
}

static void test_ev_ring(void)
{
    ev_ring_t ring;
    ev_event_t ev;
    uint32_t dropped = 99, tx_failed = 99;

    ev_ring_init(&ring, lock_enter, lock_exit, NULL);
    CHECK(ev_ring_pending(&ring) == 0);
    CHECK(!ev_ring_take_for_send(&ring, &ev));
    ev_ring_stats(&ring, &dropped, &tx_failed);
    CHECK(dropped == 0 && tx_failed == 0);

    /* produce/take round-trip preserves text/sev/timestamp and assigns
     * 1-based sequence numbers */
    CHECK(ev_ring_produce(&ring, "ota download ok", "info", 1000) == 1);
    CHECK(ev_ring_produce(&ring, "ota verify ok", "info", 1100) == 2);
    CHECK(ev_ring_pending(&ring) == 2);
    CHECK(ev_ring_take_for_send(&ring, &ev));
    CHECK_STR_EQ(ev.text, "ota download ok");
    CHECK_STR_EQ(ev.sev, "info");
    CHECK(ev.t_ms == 1000 && ev.seq == 1);
    CHECK(ev_ring_pending(&ring) == 1);
    CHECK(ev_ring_take_for_send(&ring, &ev));
    CHECK(ev.seq == 2);
    CHECK(!ev_ring_take_for_send(&ring, &ev));

    /* history retention: consumed events stay visible in the snapshot,
     * newest first (status.get contract) */
    ev_event_t snap[EV_RING_CAP];
    int n = ev_ring_snapshot_newest_first(&ring, snap, EV_RING_CAP);
    CHECK(n == 2);
    CHECK_STR_EQ(snap[0].text, "ota verify ok");
    CHECK_STR_EQ(snap[1].text, "ota download ok");

    /* tx failure accounting: consumed either way, counted when noted */
    CHECK(ev_ring_produce(&ring, "reboot scheduled", "warn", 1200) == 3);
    CHECK(ev_ring_take_for_send(&ring, &ev));
    CHECK(ev_ring_pending(&ring) == 0);
    ev_ring_note_tx_failed(&ring);
    ev_ring_stats(&ring, &dropped, &tx_failed);
    CHECK(dropped == 0 && tx_failed == 1);

    /* overwrite-oldest: beyond EV_RING_CAP the oldest pending event is
     * dropped and counted, pending count stays capped */
    ev_ring_init(&ring, NULL, NULL, NULL);
    for (int i = 0; i < EV_RING_CAP + 4; i++) {
        char text[EV_TEXT_MAX];
        snprintf(text, sizeof(text), "event-%d", i);
        (void)ev_ring_produce(&ring, text, "info", (uint64_t)i);
    }
    CHECK(ev_ring_pending(&ring) == EV_RING_CAP);
    ev_ring_stats(&ring, &dropped, &tx_failed);
    CHECK(dropped == 4);
    /* the four oldest (event-0..3) are gone; event-4 is the next to send */
    CHECK(ev_ring_take_for_send(&ring, &ev));
    CHECK_STR_EQ(ev.text, "event-4");
    /* seq numbers keep counting: event-4 was the 5th event produced */
    CHECK(ev.seq == 5);

    /* truncation guard: over-long text/sev are clipped at the buffer size
     * (documented producer behavior), not overflowing */
    ev_ring_init(&ring, NULL, NULL, NULL);
    char big_text[200];
    memset(big_text, 'x', sizeof(big_text));
    big_text[sizeof(big_text) - 1] = '\0';
    (void)ev_ring_produce(&ring, big_text, "critical+", 0);
    CHECK(ev_ring_take_for_send(&ring, &ev));
    CHECK(strlen(ev.text) == EV_TEXT_MAX - 1);
    CHECK(strlen(ev.sev) == EV_SEV_MAX - 1);
    CHECK(ev.text[EV_TEXT_MAX - 1] == '\0');

    /* every public path ran its bounded critical section symmetrically */
    CHECK(s_lock_depth == 0);
}

/* ---------------- confirm_policy (T2-R1 #4) ---------------- */

static void test_confirm_policy(void)
{
    /* selftest failed: roll back no matter what the mark reports */
    CHECK(confirm_policy_decide(false, 0) == CONFIRM_ROLLBACK);
    CHECK(confirm_policy_decide(false, -1) == CONFIRM_ROLLBACK);

    /* selftest ok + durable mark ok: confirm */
    CHECK(confirm_policy_decide(true, 0) == CONFIRM_CONFIRMED);

    /* selftest ok but mark_app_valid failed: the old code advanced the
     * stage and reported "applied" anyway - this is the T2-R1 #4 defect;
     * the policy must now keep the image pending-verify */
    CHECK(confirm_policy_decide(true, -1) == CONFIRM_MARK_FAILED);
    CHECK(confirm_policy_decide(true, 5) == CONFIRM_MARK_FAILED);
}

int main(void)
{
    test_crc32();
    test_semver();
    test_mini_json();
    test_rpc_frame();
    test_manifest();
    test_fw_config();
    test_optional_mqtt_config();
    test_ev_ring();
    test_confirm_policy();

    printf("%d checks, %d failed\n", s_run, s_fail);
    return s_fail == 0 ? 0 : 1;
}
