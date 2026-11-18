/*
 * test_telemetry_json - strict host harness for the W1 GatewayTelemetry
 * JSON encoder (design 系统设计文档.md §5.2/§6.1-§6.3, W1
 * packages/contracts/src/telemetry.ts). Pure C17; no heap, no locale
 * dependence, no I/O except the optional JSONL record emission used by the
 * cross-language verifier (verify_records.mjs parses every emitted record
 * with the LOCAL SHARED CONTRACT).
 *
 * Coverage: the §6.3 design vector byte-exact (field order locked),
 * locale-independence under setlocale(LC_ALL, ""), fixed-tenth signed
 * formatting including -0.1 / -10.2 / 0.0, first-gap null, repeated
 * same-valued samples on successive global seqs, replayed encodings with
 * byte-identical capture metadata (only the trailing "replayed" literal
 * differs), sample->seq/completed_ms never encoded, JS safe-integer and
 * 100..60000 interval bounds, fixed map/identity/candidate provenance
 * (candidate profiles never promoted), exact error codes, and the
 * documented output contract (buffer and *out_len untouched on ANY error,
 * including ERR_CAPACITY) with the TELEMETRY_JSON_MAX_BYTES bound.
 *
 * Build and run (Windows, VS2019 BuildTools x64; from host_tests dir):
 *   call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main telemetry_json\test_telemetry_json.c ^
 *       ..\main\telemetry_json.c /Fe:test_telemetry_json.exe
 *   test_telemetry_json.exe [records.jsonl]
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <locale.h>
#include <stdio.h>
#include <string.h>

#include "telemetry_json.h"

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

#define CHECK_STR_EQ(got, want)                                              \
    do {                                                                     \
        s_run++;                                                             \
        if (strcmp((got), (want)) != 0) {                                    \
            s_fail++;                                                        \
            printf("FAIL %s:%d: text mismatch\n  got : %s\n  want: %s\n",    \
                   __FILE__, __LINE__, (got), (want));                       \
        }                                                                    \
    } while (0)

#define SENT ((char)-18) /* sentinel byte 0xEE; signed char literal */

static const char *BOOT = "8f67b2a0c1d345ee";

/* ---- sample builders (fixed map §4.3) ---- */

static void mk_meta(telemetry_json_meta_t *m, uint64_t seq, bool replayed)
{
    memset(m, 0, sizeof(*m));
    m->gateway_id = "gw-001";
    m->boot_id = BOOT;
    m->seq = seq;
    m->profile_version = "1.0.0";
    m->clock_synced = true;
    m->timestamp_ms = 1800000000000ULL;
    m->replayed = replayed;
}

static void mk_light(bus_task_sample_t *s, size_t ep, uint32_t lux,
                     uint16_t raw, uint64_t captured, uint32_t lag,
                     bool has_actual, uint64_t actual)
{
    memset(s, 0, sizeof(*s));
    s->endpoint = ep;
    s->channel = 2u;
    s->addr = (uint8_t)(ep == 0u ? 1u : 3u);
    s->driver = SENSOR_DRIVER_MT_LIGHT;
    s->candidate = false;
    s->captured_ms = captured;
    s->completed_ms = captured;
    s->accepted_interval_ms = 200u;
    s->has_actual_interval_ms = has_actual;
    s->actual_interval_ms = actual;
    s->schedule_lag_ms = lag;
    s->raw[0] = raw;
    s->raw_count = 1u;
    s->sample.valid = true;
    s->sample.candidate = false;
    s->sample.quality = SENSOR_OK;
    s->sample.fields = SENSOR_FIELD_LIGHT;
    s->sample.lux = lux;
}

static void mk_tastek(bus_task_sample_t *s, int16_t temp, uint16_t rh,
                      uint16_t raw0, uint16_t raw1, uint64_t captured,
                      uint32_t lag)
{
    memset(s, 0, sizeof(*s));
    s->endpoint = 2u;
    s->channel = 3u;
    s->addr = 2u;
    s->driver = SENSOR_DRIVER_TASTEK_TH;
    s->candidate = false;
    s->captured_ms = captured;
    s->completed_ms = captured;
    s->accepted_interval_ms = 200u;
    s->has_actual_interval_ms = true;
    s->actual_interval_ms = 205u;
    s->schedule_lag_ms = lag;
    s->raw[0] = raw0;
    s->raw[1] = raw1;
    s->raw_count = 2u;
    s->sample.valid = true;
    s->sample.candidate = false;
    s->sample.quality = SENSOR_OK;
    s->sample.fields = SENSOR_FIELD_TEMP | SENSOR_FIELD_HUMIDITY;
    s->sample.rh_x10 = rh;
    s->sample.temp_c_x10 = temp;
}

static void mk_co2(bus_task_sample_t *s, uint16_t ppm, uint16_t raw,
                   uint64_t captured, uint32_t lag)
{
    memset(s, 0, sizeof(*s));
    s->endpoint = 3u;
    s->channel = 3u;
    s->addr = 1u;
    s->driver = SENSOR_DRIVER_CO2_U16_CANDIDATE;
    s->candidate = true;
    s->captured_ms = captured;
    s->completed_ms = captured;
    s->accepted_interval_ms = 200u;
    s->has_actual_interval_ms = true;
    s->actual_interval_ms = 205u;
    s->schedule_lag_ms = lag;
    s->raw[0] = raw;
    s->raw_count = 1u;
    s->sample.valid = true;
    s->sample.candidate = true;
    s->sample.quality = SENSOR_OK;
    s->sample.fields = SENSOR_FIELD_CO2;
    s->sample.co2_ppm = ppm;
}

static void mk_soil(bus_task_sample_t *s, int16_t temp, uint16_t rh,
                    uint16_t raw0, uint16_t raw1, uint64_t captured,
                    uint32_t lag)
{
    memset(s, 0, sizeof(*s));
    s->endpoint = 4u;
    s->channel = 3u;
    s->addr = 4u;
    s->driver = SENSOR_DRIVER_MT40_SOIL_CANDIDATE;
    s->candidate = true;
    s->captured_ms = captured;
    s->completed_ms = captured;
    s->accepted_interval_ms = 200u;
    s->has_actual_interval_ms = true;
    s->actual_interval_ms = 205u;
    s->schedule_lag_ms = lag;
    s->raw[0] = raw0;
    s->raw[1] = raw1;
    s->raw_count = 2u;
    s->sample.valid = true;
    s->sample.candidate = true;
    s->sample.quality = SENSOR_OK;
    s->sample.fields = SENSOR_FIELD_TEMP | SENSOR_FIELD_HUMIDITY;
    s->sample.rh_x10 = rh;
    s->sample.temp_c_x10 = temp;
}

/* +1 lets the harness NUL-terminate for string checks; the encoder itself
 * writes at most TELEMETRY_JSON_MAX_BYTES and never a NUL (its contract). */
static char BUF[TELEMETRY_JSON_MAX_BYTES + 1u];
static size_t BUF_LEN;

static telemetry_json_status_t enc(const telemetry_json_meta_t *m,
                                   const bus_task_sample_t *s, size_t cap)
{
    telemetry_json_status_t st;
    BUF_LEN = SIZE_MAX;
    memset(BUF, SENT, sizeof(BUF));
    st = telemetry_json_encode(m, s, BUF, cap, &BUF_LEN);
    if (st == TELEMETRY_JSON_OK && BUF_LEN < sizeof(BUF)) {
        BUF[BUF_LEN] = '\0'; /* harness-only convenience */
    }
    return st;
}

/* ---- §6.3 design vector byte-exact ---- */

static const char *GOLDEN =
    "{\"schema_version\":1,"
    "\"message_id\":\"gw-001:8f67b2a0c1d345ee:27\","
    "\"source_id\":\"gw-001\","
    "\"boot_id\":\"8f67b2a0c1d345ee\","
    "\"seq\":27,"
    "\"timestamp_ms\":1800000000000,"
    "\"uptime_ms\":27000,"
    "\"clock_synced\":true,"
    "\"device_id\":\"gw-001/modbus/3/9600/2\","
    "\"bus\":{\"port\":3,\"connector\":\"J11\",\"baudrate\":9600,\"address\":2},"
    "\"profile_id\":\"tastek_th\","
    "\"profile_version\":\"1.0.0\","
    "\"sample_interval_ms\":200,"
    "\"actual_interval_ms\":205,"
    "\"schedule_lag_ms\":5,"
    "\"values\":{\"temperature\":23.4,\"humidity\":55.6},"
    "\"quality\":{\"temperature\":\"good\",\"humidity\":\"good\"},"
    "\"registers\":[556,234],"
    "\"replayed\":false}";

static void test_golden_vector(void)
{
    telemetry_json_meta_t m;
    bus_task_sample_t s;

    mk_meta(&m, 27u, false);
    mk_tastek(&s, 234, 556u, 556u, 234u, 27000u, 5u);
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    CHECK(BUF_LEN == strlen(GOLDEN));
    CHECK_STR_EQ(BUF, GOLDEN);

    /* Locale independence: same bytes under the OS default locale. */
    (void)setlocale(LC_ALL, "");
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    CHECK(BUF_LEN == strlen(GOLDEN));
    CHECK_STR_EQ(BUF, GOLDEN);
    (void)setlocale(LC_ALL, "C");
}

/* ---- fixed-tenth signed values incl. -0.1 ---- */

static void test_fixed_tenth(void)
{
    telemetry_json_meta_t m;
    bus_task_sample_t s;
    char copy[TELEMETRY_JSON_MAX_BYTES + 1u];

    mk_meta(&m, 1u, false);

    mk_soil(&s, -1, 255u, 255u, 65535u, 1000u, 4u); /* temp -0.1 */
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    memcpy(copy, BUF, BUF_LEN);
    copy[BUF_LEN] = '\0';
    CHECK(strstr(copy, "\"soil_temperature\":-0.1") != NULL);
    CHECK(strstr(copy, "\"soil_moisture\":25.5") != NULL);
    CHECK(strstr(copy, "-0.0") == NULL); /* no zero-sign artifacts */

    mk_tastek(&s, -102, 556u, 556u, 65434u, 1000u, 4u); /* -10.2 */
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    memcpy(copy, BUF, BUF_LEN);
    copy[BUF_LEN] = '\0';
    CHECK(strstr(copy, "\"temperature\":-10.2") != NULL);
    CHECK(strstr(copy, "\"humidity\":55.6") != NULL);

    mk_tastek(&s, 0, 0u, 0u, 0u, 1000u, 4u);
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    memcpy(copy, BUF, BUF_LEN);
    copy[BUF_LEN] = '\0';
    CHECK(strstr(copy, "\"temperature\":0.0") != NULL);
    CHECK(strstr(copy, "\"humidity\":0.0") != NULL);

    mk_tastek(&s, -32768, 1000u, 1000u, 32768u, 1000u, 4u); /* -3276.8 */
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    memcpy(copy, BUF, BUF_LEN);
    copy[BUF_LEN] = '\0';
    CHECK(strstr(copy, "\"temperature\":-3276.8") != NULL);
}

/* ---- first gap null / interval emission ---- */

static void test_first_gap_null(void)
{
    telemetry_json_meta_t m;
    bus_task_sample_t s;
    char copy[TELEMETRY_JSON_MAX_BYTES + 1u];

    mk_meta(&m, 25u, false);
    mk_light(&s, 0u, 1234u, 1234u, 12345u, 3u, false, 0u);
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    memcpy(copy, BUF, BUF_LEN);
    copy[BUF_LEN] = '\0';
    CHECK(strstr(copy, "\"actual_interval_ms\":null") != NULL);
    CHECK(strstr(copy, "\"schedule_lag_ms\":3") != NULL);
    CHECK(strstr(copy, "\"uptime_ms\":12345") != NULL);
    CHECK(strstr(copy, "\"message_id\":\"gw-001:8f67b2a0c1d345ee:25\"") != NULL);
    CHECK(strstr(copy, "\"device_id\":\"gw-001/modbus/2/9600/1\"") != NULL);
    CHECK(strstr(copy, "\"illuminance\":1234") != NULL);
    CHECK(strstr(copy, "\"registers\":[1234]") != NULL);
}

/* ---- replay immutability and per-endpoint seq exclusion ---- */

static void test_replay_and_seq(void)
{
    telemetry_json_meta_t fresh;
    telemetry_json_meta_t replay;
    bus_task_sample_t s;
    char fresh_buf[TELEMETRY_JSON_MAX_BYTES + 1u];
    size_t fresh_len = 0u;
    size_t replay_len = 0u;
    size_t marker;

    mk_meta(&fresh, 27u, false);
    mk_tastek(&s, -102, 556u, 556u, 65434u, 12745u, 5u);
    CHECK(telemetry_json_encode(&fresh, &s, fresh_buf, TELEMETRY_JSON_MAX_BYTES,
                                &fresh_len) == TELEMETRY_JSON_OK);
    fresh_buf[fresh_len] = '\0'; /* harness-only convenience */

    mk_meta(&replay, 27u, true); /* same capture metadata, replayed=true */
    CHECK(enc(&replay, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    replay_len = BUF_LEN;

    /* Only the trailing "replayed" literal differs; every capture field
     * (message_id, seq, timestamps, values, ...) is byte-identical. "true"
     * is one char shorter than "false". */
    CHECK(replay_len == fresh_len - 1u);
    marker = fresh_len - strlen("\"replayed\":false}");
    CHECK(fresh_len > strlen("\"replayed\":false}"));
    CHECK(memcmp(fresh_buf, BUF, marker) == 0);
    CHECK_STR_EQ(BUF + marker, "\"replayed\":true}");
    CHECK_STR_EQ(fresh_buf + marker, "\"replayed\":false}");

    /* The bus_task per-endpoint seq is NEVER encoded: the wire seq comes
     * from the caller's global boot sequence. */
    {
        bus_task_sample_t s2 = s;
        char buf2[TELEMETRY_JSON_MAX_BYTES];
        size_t len2 = 0u;
        s2.seq = 999u;         /* per-endpoint emission seq: ignored */
        s2.completed_ms += 5u; /* transport-side emission time: ignored */
        CHECK(telemetry_json_encode(&fresh, &s2, buf2, sizeof(buf2),
                                    &len2) == TELEMETRY_JSON_OK);
        CHECK(len2 == fresh_len);
        CHECK(memcmp(buf2, fresh_buf, fresh_len) == 0);
    }
}

/* ---- meta validation (exact errors, untouched output) ---- */

static void test_meta_errors(void)
{
    telemetry_json_meta_t m;
    bus_task_sample_t s;
    char probe[TELEMETRY_JSON_MAX_BYTES];
    size_t probe_len;
    char sentinel[64];

    mk_meta(&m, 27u, false);
    mk_tastek(&s, 234, 556u, 556u, 234u, 27000u, 5u);

    CHECK(enc(NULL, &s, sizeof(BUF)) == TELEMETRY_JSON_ERR_NULL);
    CHECK(enc(&m, NULL, sizeof(BUF)) == TELEMETRY_JSON_ERR_NULL);
    memset(sentinel, SENT, sizeof(sentinel));
    probe_len = SIZE_MAX;
    CHECK(telemetry_json_encode(&m, &s, sentinel, sizeof(sentinel),
                                NULL) == TELEMETRY_JSON_ERR_NULL);
    CHECK(sentinel[0] == SENT && sentinel[63] == SENT);

    /* buffer and *out_len untouched on every metadata error */
    memset(probe, SENT, sizeof(probe));
    probe_len = SIZE_MAX;
    m.gateway_id = "GW-001";
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    CHECK(probe[0] == SENT && probe_len == SIZE_MAX);
    m.gateway_id = "";
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.gateway_id = "-bad";
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.gateway_id =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; /* 49 chars */
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.gateway_id = "gw-001";

    m.boot_id = "8f67b2a0c1d345e"; /* 15 */
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.boot_id = "8f67b2a0c1d345ee0"; /* 17 */
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.boot_id = "8F67B2A0C1D345EE"; /* uppercase */
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.boot_id = "g867b2a0c1d345ee"; /* non-hex */
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.boot_id = BOOT;

    /* Regression: valid gateway_id + boot_id with a NULL profile_version
     * must return ERR_META without reading the string (the previous
     * semver_valid strlen(NULL) crash) and without touching the output. */
    memset(probe, SENT, sizeof(probe));
    probe_len = SIZE_MAX;
    m.profile_version = NULL;
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    CHECK(probe[0] == SENT && probe_len == SIZE_MAX);
    m.profile_version = "1.0.0";

    m.seq = TELEMETRY_JSON_JS_MAX + 1u; /* 2^53: not a JS safe integer */
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.seq = TELEMETRY_JSON_JS_MAX;
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_OK); /* exact bound accepted */
    m.seq = 27u;

    m.profile_version = "1.0";
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.profile_version = "01.0.0"; /* leading zero */
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.profile_version = "1.0.0-"; /* empty prerelease */
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.profile_version = "1.0.0-alpha..1";
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.profile_version = "1.0.0+";
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.profile_version = "2147483648.0.0"; /* core > 2^31-1 */
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    {
        /* SemVer length bound: > 255 chars rejected, 255 accepted. */
        static char version[257];
        memset(version, 'a', sizeof(version));
        version[0] = '1';
        version[1] = '.';
        version[2] = '0';
        version[3] = '.';
        version[4] = '0';
        version[5] = '-';
        version[256] = '\0'; /* 256 chars */
        m.profile_version = version;
        CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe),
                                    &probe_len) == TELEMETRY_JSON_ERR_META);
        version[255] = '\0'; /* 255 chars */
        m.profile_version = version;
        CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe),
                                    &probe_len) == TELEMETRY_JSON_OK);
    }
    m.profile_version = "1.0.0-alpha.1+b.2";
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_OK);

    m.clock_synced = true;
    m.timestamp_ms = TELEMETRY_JSON_JS_MAX + 1u;
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_ERR_META);
    m.timestamp_ms = TELEMETRY_JSON_JS_MAX;
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &probe_len) ==
          TELEMETRY_JSON_OK);
    /* Unsynced: timestamp_ms is ignored and the wire value is null. */
    m.clock_synced = false;
    m.timestamp_ms = 123u;
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    {
        char copy[TELEMETRY_JSON_MAX_BYTES + 1u];
        memcpy(copy, BUF, BUF_LEN);
        copy[BUF_LEN] = '\0';
        CHECK(strstr(copy, "\"timestamp_ms\":null") != NULL);
        CHECK(strstr(copy, "\"clock_synced\":false") != NULL);
    }
}

/* ---- sample validation (fixed map / provenance / bounds) ---- */

static void test_sample_errors(void)
{
    telemetry_json_meta_t m;
    bus_task_sample_t s;
    char probe[TELEMETRY_JSON_MAX_BYTES];
    size_t probe_len = SIZE_MAX;

    mk_meta(&m, 27u, false);
    mk_light(&s, 0u, 1234u, 1234u, 12345u, 3u, true, 200u);

    memset(probe, SENT, sizeof(probe));
    probe_len = SIZE_MAX;
#define SAMPLE_ERR(msg)                                                       \
    do {                                                                      \
        CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe),             \
                                    &probe_len) == TELEMETRY_JSON_ERR_SAMPLE); \
        CHECK(probe[0] == SENT && probe_len == SIZE_MAX);                     \
    } while (0)

    s.sample.valid = false;
    SAMPLE_ERR("valid");
    s.sample.valid = true;
    s.sample.quality = SENSOR_OUT_OF_RANGE;
    SAMPLE_ERR("quality");
    s.sample.quality = SENSOR_OK;

    s.endpoint = 5u;
    SAMPLE_ERR("endpoint");
    s.endpoint = 0u;
    s.channel = 3u;
    SAMPLE_ERR("channel");
    s.channel = 2u;
    s.addr = 3u;
    SAMPLE_ERR("addr");
    s.addr = 1u;
    s.driver = SENSOR_DRIVER_TASTEK_TH;
    SAMPLE_ERR("driver");
    s.driver = SENSOR_DRIVER_MT_LIGHT;
    s.candidate = true;
    SAMPLE_ERR("candidate promote");
    s.candidate = false;
    s.sample.fields = 0u;
    SAMPLE_ERR("fields");
    s.sample.fields = SENSOR_FIELD_LIGHT | SENSOR_FIELD_TEMP;
    SAMPLE_ERR("fields extra");
    s.sample.fields = SENSOR_FIELD_LIGHT;
    s.raw_count = 2u;
    SAMPLE_ERR("raw_count");
    s.raw_count = 1u;

    s.accepted_interval_ms = 99u;
    SAMPLE_ERR("interval low");
    s.accepted_interval_ms = 60001u;
    SAMPLE_ERR("interval high");
    s.accepted_interval_ms = 60000u;
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    s.accepted_interval_ms = 100u;
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    s.accepted_interval_ms = 200u;

    s.captured_ms = TELEMETRY_JSON_JS_MAX + 1u;
    SAMPLE_ERR("captured");
    s.captured_ms = TELEMETRY_JSON_JS_MAX;
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    s.captured_ms = 12345u;
    s.actual_interval_ms = TELEMETRY_JSON_JS_MAX + 1u;
    SAMPLE_ERR("actual");
    s.actual_interval_ms = 205u;
    s.schedule_lag_ms = TELEMETRY_JSON_JS_MAX + 1u;
    SAMPLE_ERR("lag");
    s.schedule_lag_ms = 3u;

    /* Candidate provenance: candidate drivers require the candidate mark
     * and always emit *_candidate profile IDs — never promoted. */
    mk_co2(&s, 350u, 350u, 1000u, 4u);
    s.candidate = false;
    SAMPLE_ERR("co2 promote");
    s.sample.candidate = false;
    SAMPLE_ERR("co2 sample promote");
    s.candidate = true;
    s.sample.candidate = true;
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    {
        char copy[TELEMETRY_JSON_MAX_BYTES + 1u];
        memcpy(copy, BUF, BUF_LEN);
        copy[BUF_LEN] = '\0';
        CHECK(strstr(copy, "\"profile_id\":\"co2_u16_candidate\"") != NULL);
    }
    mk_soil(&s, -100, 255u, 255u, 65532u, 1000u, 4u);
    CHECK(enc(&m, &s, sizeof(BUF)) == TELEMETRY_JSON_OK);
    {
        char copy[TELEMETRY_JSON_MAX_BYTES + 1u];
        memcpy(copy, BUF, BUF_LEN);
        copy[BUF_LEN] = '\0';
        CHECK(strstr(copy, "\"profile_id\":\"mt40_soil_candidate\"") != NULL);
    }
#undef SAMPLE_ERR
}

/* ---- output contract: capacity, untouched buffers, bound ---- */

static void test_capacity_contract(void)
{
    telemetry_json_meta_t m;
    bus_task_sample_t s;
    char probe[TELEMETRY_JSON_MAX_BYTES];
    size_t probe_len;
    size_t need = 0u;
    size_t i;

    mk_meta(&m, 27u, false);
    mk_tastek(&s, 234, 556u, 556u, 234u, 27000u, 5u);
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &need) ==
          TELEMETRY_JSON_OK);
    CHECK(need == strlen(GOLDEN));

    /* One byte short: ERR_CAPACITY, buffer and *out_len untouched. */
    memset(probe, SENT, sizeof(probe));
    probe_len = SIZE_MAX;
    CHECK(telemetry_json_encode(&m, &s, probe, need - 1u, &probe_len) ==
          TELEMETRY_JSON_ERR_CAPACITY);
    CHECK(probe_len == SIZE_MAX);
    for (i = 0u; i < sizeof(probe); i++) {
        CHECK(probe[i] == SENT);
        if (probe[i] != SENT) {
            break;
        }
    }
    /* Exact fit succeeds and writes exactly need bytes. */
    memset(probe, SENT, sizeof(probe));
    probe_len = 0u;
    CHECK(telemetry_json_encode(&m, &s, probe, need, &probe_len) ==
          TELEMETRY_JSON_OK);
    CHECK(probe_len == need);
    CHECK(memcmp(probe, GOLDEN, need) == 0);
    CHECK(probe_len <= TELEMETRY_JSON_MAX_BYTES);
}

static void test_worst_case_bound(void)
{
    telemetry_json_meta_t m;
    bus_task_sample_t s;
    char version[256];
    static char gw48[49];
    char probe[TELEMETRY_JSON_MAX_BYTES];
    size_t need = 0u;
    size_t i;

    /* Worst case: 48-char gateway id, 255-char SemVer, every integer at
     * the JS safe bound, longest field names (soil). */
    memset(&m, 0, sizeof(m));
    memset(version, 'a', sizeof(version));
    version[0] = '1';
    version[1] = '.';
    version[2] = '0';
    version[3] = '.';
    version[4] = '0';
    version[5] = '-';
    version[255] = '\0';
    memset(gw48, 'b', 48u);
    gw48[0] = 'a';
    gw48[48] = '\0';
    CHECK(strlen(gw48) == 48u);
    m.gateway_id = gw48;
    m.boot_id = BOOT;
    m.seq = TELEMETRY_JSON_JS_MAX;
    m.profile_version = version;
    m.clock_synced = true;
    m.timestamp_ms = TELEMETRY_JSON_JS_MAX;
    m.replayed = false;
    mk_soil(&s, -32768, 65535u, 65535u, 65535u, TELEMETRY_JSON_JS_MAX, 0u);
    s.schedule_lag_ms = TELEMETRY_JSON_JS_MAX;
    s.accepted_interval_ms = 60000u;
    CHECK(telemetry_json_encode(&m, &s, probe, sizeof(probe), &need) ==
          TELEMETRY_JSON_OK);
    CHECK(need <= TELEMETRY_JSON_MAX_BYTES);
    CHECK(need > 500u); /* sanity: the document is substantial */
    for (i = 0u; i < need; i++) {
        CHECK(probe[i] != SENT);
        if (probe[i] == SENT) {
            break;
        }
    }
    printf("worst-case encoded length: %zu bytes (bound %u)\n", need,
           (unsigned)TELEMETRY_JSON_MAX_BYTES);
}

/* ---- cross-language record emission (5 endpoint + 2 scenario records) ---- */

static FILE *open_out(const char *path)
{
    FILE *f = NULL;
#ifdef _MSC_VER
    if (fopen_s(&f, path, "wb") != 0) {
        return NULL;
    }
#else
    f = fopen(path, "wb");
#endif
    return f;
}

static int emit_records(const char *path)
{
    telemetry_json_meta_t m;
    bus_task_sample_t s;
    FILE *f = open_out(path);
    unsigned r;

    if (f == NULL) {
        printf("FAIL cannot open records file: %s\n", path);
        return 1;
    }
    for (r = 0u; r < 7u; r++) {
        switch (r) {
        case 0u: /* light-1: first gap null, addr 1 on J9 */
            mk_meta(&m, 25u, false);
            mk_light(&s, 0u, 1234u, 1234u, 12345u, 3u, false, 0u);
            break;
        case 1u: /* light-2 */
            mk_meta(&m, 26u, false);
            mk_light(&s, 1u, 12340u, 1234u, 12545u, 4u, true, 205u);
            break;
        case 2u: /* air-th: negative temperature */
            mk_meta(&m, 27u, false);
            mk_tastek(&s, -102, 556u, 556u, 65434u, 12745u, 5u);
            break;
        case 3u: /* co2-1: SAME address 1 as light-1, different channel */
            mk_meta(&m, 28u, false);
            mk_co2(&s, 350u, 350u, 12945u, 4u);
            break;
        case 4u: /* soil-th: -0.1 negative, candidate profile */
            mk_meta(&m, 29u, false);
            mk_soil(&s, -1, 255u, 255u, 65535u, 13145u, 6u);
            break;
        case 5u: /* repeated same values, new global seq */
            mk_meta(&m, 30u, false);
            mk_tastek(&s, -102, 556u, 556u, 65434u, 13345u, 2u);
            break;
        default: /* replay of record 3 (same capture metadata) */
            mk_meta(&m, 27u, true);
            mk_tastek(&s, -102, 556u, 556u, 65434u, 12745u, 5u);
            break;
        }
        if (enc(&m, &s, sizeof(BUF)) != TELEMETRY_JSON_OK) {
            printf("FAIL record %u encode\n", r);
            fclose(f);
            return 1;
        }
        if (fwrite(BUF, 1u, BUF_LEN, f) != BUF_LEN || fputc('\n', f) < 0) {
            printf("FAIL record %u write\n", r);
            fclose(f);
            return 1;
        }
    }
    fclose(f);
    printf("emitted 7 records (5 endpoints + repeat + replay) to %s\n", path);
    return 0;
}

int main(int argc, char **argv)
{
    int emit_rc = 0;

    test_golden_vector();
    test_fixed_tenth();
    test_first_gap_null();
    test_replay_and_seq();
    test_meta_errors();
    test_sample_errors();
    test_capacity_contract();
    test_worst_case_bound();

    if (argc >= 2) {
        emit_rc = emit_records(argv[1]);
    }

    printf("%d checks, %d failed\n", s_run, s_fail);
    if (s_fail == 0 && emit_rc == 0) {
        printf("TELEMETRY_JSON HOST TESTS: PASS\n");
        return 0;
    }
    return 1;
}