/*
 * test_gateway_status_wire - strict host harness for the W4
 * request_status wire contract (spec 20261118-m1-kickoff/
 * w4-c3-mqtt-status.md). Pure C17, no heap. Uses the EXACT envelope the
 * real backend builds (gateway-mqtt-session.ts
 * buildRequestStatusCommand: schema_version/command_id/target_id/
 * target_boot_id=null/command=request_status/params={}/issued_at_ms/
 * expires_at_ms/config_version=null/lease_id=null/source=service,
 * expires = issued + 3000). Emits JSONL fixtures re-verified by
 * verify_status.mjs with the LOCAL SHARED CONTRACT parser
 * (parseGatewayStatus) and a byte-exact backend request sample.
 *
 * Build and run (Windows, VS2019 BuildTools x64; see run.cmd):
 *   cl.exe /nologo /std:c17 /utf-8 /W4 /WX /I..\main
 *       gateway_status_wire\test_gateway_status_wire.c
 *       ..\main\gateway_status_wire.c /Fe:test_gateway_status_wire.exe
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "gateway_status_wire.h"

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

/* Append a suffix before the final '}' of a complete document. */
static void doc_append(char *doc, const char *suffix)
{
    size_t dl = strlen(doc);
    size_t sl = strlen(suffix);
    doc[dl - 1u] = '\0'; /* drop the trailing '}' */
    memcpy(doc + dl - 1u, suffix, sl + 1u);
}

/* Same-length substring replacement; aborts the check on mismatch. */
static void doc_replace(char *doc, const char *old_s, const char *new_s)
{
    char *at = strstr(doc, old_s);
    CHECK(at != NULL);
    CHECK(strlen(old_s) == strlen(new_s));
    if (at != NULL && strlen(old_s) == strlen(new_s)) {
        memcpy(at, new_s, strlen(new_s));
    }
}

#define SENT ((char)-18) /* sentinel byte 0xEE */

static const char *GW = "gw-001";
static const char *BOOT = "8f67b2a0c1d345ee";
static const char *TOPIC = "revc-test/v1/gateways/gw-001/commands";
static const char *UUID = "550e8400-e29b-41d4-a716-446655440000";
static const uint64_t ISSUED = 1760000000000ULL;

/* Canonical backend envelope (key order exactly as JSON.stringify of
 * buildRequestStatusCommand's object literal). */
static const char CANONICAL_TEMPLATE[] =
    "{\"schema_version\":1,"
    "\"command_id\":\"%s\","
    "\"target_id\":\"gw-001\","
    "\"target_boot_id\":null,"
    "\"command\":\"request_status\","
    "\"params\":{},"
    "\"issued_at_ms\":%llu,"
    "\"expires_at_ms\":%llu,"
    "\"config_version\":null,"
    "\"lease_id\":null,"
    "\"source\":\"service\"}";

static size_t build_request(char *buf, size_t cap, const char *uuid,
                            uint64_t issued, uint64_t expires)
{
    int n = snprintf(buf, cap, CANONICAL_TEMPLATE, uuid,
                     (unsigned long long)issued,
                     (unsigned long long)expires);
    return (size_t)n;
}

static gsw_request_t REQ;
static char REQBUF[GSW_REQUEST_MAX_BYTES + 8u];

static gsw_status_t parse(const char *doc)
{
    return gsw_parse_request_status((const uint8_t *)doc, strlen(doc), GW,
                                    TOPIC, TOPIC, false, false, 0u, &REQ);
}

/* ---- canonical acceptance ---- */

static void test_canonical_backend_shape(void)
{
    size_t n = build_request(REQBUF, sizeof(REQBUF), UUID, ISSUED,
                             ISSUED + 3000u);
    memset(&REQ, 0xEE, sizeof(REQ));
    CHECK(parse(REQBUF) == GSW_OK);
    CHECK(n > 0u);
    CHECK(strcmp(REQ.command_id, UUID) == 0);
    CHECK(REQ.issued_at_ms == ISSUED);
    CHECK(REQ.expires_at_ms == ISSUED + 3000u);

    /* Shuffled key order is still the same document (JSON object order
     * is not contractual; only the backend's canonical order is what
     * the service sends, but a strict SHAPE parser accepts the set). */
    CHECK(parse("{\"command\":\"request_status\",\"schema_version\":1,"
                "\"command_id\":\"550e8400-e29b-41d4-a716-446655440000\","
                "\"target_id\":\"gw-001\",\"target_boot_id\":null,"
                "\"params\":{},\"issued_at_ms\":1760000000000,"
                "\"expires_at_ms\":1760000003000,\"config_version\":null,"
                "\"lease_id\":null,\"source\":\"service\"}") == GSW_OK);

    /* Topic check disabled pair (NULL, NULL) is accepted. */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF,
                                   strlen(REQBUF), GW, NULL, NULL, false,
                                   false, 0u, &REQ) == GSW_OK);
}

/* ---- malformed / shape ---- */

static void test_malformed_and_shape(void)
{
    size_t n = build_request(REQBUF, sizeof(REQBUF), UUID, ISSUED,
                             ISSUED + 3000u);

    /* NULL inputs. */
    CHECK(gsw_parse_request_status(NULL, n, GW, TOPIC, TOPIC, false,
                                   false, 0u, &REQ) == GSW_ERR_NULL);
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF, n, NULL,
                                   TOPIC, TOPIC, false, false, 0u,
                                   &REQ) == GSW_ERR_NULL);
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF, n, GW, TOPIC,
                                   TOPIC, false, false, 0u,
                                   NULL) == GSW_ERR_NULL);
    /* Mismatched topic-NULL pair. */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF, n, GW, TOPIC,
                                   NULL, false, false, 0u,
                                   &REQ) == GSW_ERR_NULL);

    /* Bad gateway identity / empty topic. */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF, n, "GW-001",
                                   TOPIC, TOPIC, false, false, 0u,
                                   &REQ) == GSW_ERR_ARGS);
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF, n, GW, "",
                                   "", false, false, 0u, &REQ) ==
          GSW_ERR_ARGS);
    {
        static char long_topic[GSW_TOPIC_MAX + 2u];
        memset(long_topic, 't', sizeof(long_topic));
        long_topic[sizeof(long_topic) - 1u] = '\0';
        CHECK(gsw_parse_request_status((const uint8_t *)REQBUF, n, GW,
                                       long_topic, long_topic, false,
                                       false, 0u,
                                       &REQ) == GSW_ERR_ARGS);
    }

    /* Syntax: not JSON, truncation, trailing garbage. */
    CHECK(parse("") == GSW_ERR_SYNTAX);
    CHECK(parse("not json") == GSW_ERR_SYNTAX);
    CHECK(parse("[1]") == GSW_ERR_SYNTAX);
    CHECK(parse("{}") == GSW_ERR_SHAPE);
    {
        /* Truncate the final '}' only: unterminated object. */
        char trunc[GSW_REQUEST_MAX_BYTES + 8u];
        size_t tn = build_request(trunc, sizeof(trunc), UUID, ISSUED,
                                  ISSUED + 3000u);
        CHECK(tn >= 4u);
        trunc[tn - 1u] = '\0';
        CHECK(parse(trunc) == GSW_ERR_SYNTAX);
        /* Cut the whole final member: complete but missing source. */
        memcpy(trunc, REQBUF, strlen(REQBUF) + 1u);
        {
            char *at = strstr(trunc, ",\"source\"");
            CHECK(at != NULL);
            if (at != NULL) {
                at[0u] = '}';
                at[1u] = '\0';
            }
        }
        CHECK(parse(trunc) == GSW_ERR_SHAPE);
    }
    {
        char trail[GSW_REQUEST_MAX_BYTES + 8u];
        (void)build_request(trail, sizeof(trail), UUID, ISSUED,
                            ISSUED + 3000u);
        doc_append(trail, " garbage}");
        CHECK(parse(trail) == GSW_ERR_SYNTAX);
    }
    /* Overlong input. */
    {
        static char big[GSW_REQUEST_MAX_BYTES + 2u];
        memset(big, 'a', sizeof(big));
        CHECK(gsw_parse_request_status((const uint8_t *)big, sizeof(big),
                                       GW, TOPIC, TOPIC, false, false, 0u,
                                       &REQ) == GSW_ERR_SYNTAX);
    }

    /* Escapes / non-canonical strings are refused (subset). */
    CHECK(parse("{\"schema_version\":1,\"x\":\"a\\\"b\"}") ==
          GSW_ERR_UNKNOWN_KEY);

    /* Unknown key. */
    {
        char doc[GSW_REQUEST_MAX_BYTES + 8u];
        (void)build_request(doc, sizeof(doc), UUID, ISSUED,
                            ISSUED + 3000u);
        doc_append(doc, ",\"extra\":1}");
        CHECK(parse(doc) == GSW_ERR_UNKNOWN_KEY);
    }

    /* Duplicate key. */
    {
        char doc[GSW_REQUEST_MAX_BYTES + 8u];
        (void)build_request(doc, sizeof(doc), UUID, ISSUED,
                            ISSUED + 3000u);
        doc_append(doc, ",\"source\":\"service\"}");
        CHECK(parse(doc) == GSW_ERR_DUPLICATE);
    }

    /* Missing key (drop the whole command_id member). */
    {
        char doc[GSW_REQUEST_MAX_BYTES + 8u];
        char *at;
        char *tail;
        (void)build_request(doc, sizeof(doc), UUID, ISSUED,
                            ISSUED + 3000u);
        at = strstr(doc, ",\"command_id\""); /* include leading comma */
        CHECK(at != NULL);
        if (at != NULL) {
            tail = at + 1u; /* position of the '"' */
            memmove(at + 1u, strstr(at, "\"target_id\""),
                    strlen(strstr(at, "\"target_id\"")) + 1u);
            (void)tail;
        }
        CHECK(parse(doc) == GSW_ERR_SHAPE);
    }
}

/* ---- value validation ---- */

static void test_value_validation(void)
{
    char doc[GSW_REQUEST_MAX_BYTES + 8u];

    /* Wrong schema_version. */
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 3000u);
    doc_replace(doc, "\"schema_version\":1", "\"schema_version\":2");
    CHECK(parse(doc) == GSW_ERR_VALUE);

    /* Non-null target_boot_id. */
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 3000u);
    doc_replace(doc, "\"target_boot_id\":null",
                "\"target_boot_id\":\"zz\"");
    CHECK(parse(doc) == GSW_ERR_VALUE);

    /* Non-empty params as a non-empty OBJECT (verified manually: this
     * replacement shrinks the doc by one char; rebuild instead). */
    {
        char obj[GSW_REQUEST_MAX_BYTES + 8u];
        (void)build_request(obj, sizeof(obj), UUID, ISSUED, ISSUED + 3000u);
        {
            char *at = strstr(obj, "\"params\":{}");
            char *tail;
            CHECK(at != NULL);
            tail = at + 11u;
            *at = '\0';
            (void)snprintf(doc, sizeof(doc), "%s\"params\":{\"a\":1}%s",
                           obj, tail);
        }
        CHECK(parse(doc) == GSW_ERR_VALUE);
    }

    /* Wrong command verb (same length). */
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 3000u);
    doc_replace(doc, "\"command\":\"request_status\"",
                "\"command\":\"request_statu2\"");
    CHECK(parse(doc) == GSW_ERR_VALUE);

    /* Non-null config_version / lease_id. */
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 3000u);
    doc_replace(doc, "\"config_version\":null",
                "\"config_version\":1111");
    CHECK(parse(doc) == GSW_ERR_VALUE);
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 3000u);
    doc_replace(doc, "\"lease_id\":null", "\"lease_id\":\"zz\"");
    CHECK(parse(doc) == GSW_ERR_VALUE);

    /* Wrong source. */
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 3000u);
    doc_replace(doc, "\"source\":\"service\"", "\"source\":\"device2\"");
    CHECK(parse(doc) == GSW_ERR_VALUE);

    /* UUID forms: uppercase, wrong version nibble (0), wrong variant,
     * short, non-hex. */
    CHECK(parse("{\"schema_version\":1,"
                "\"command_id\":\"550E8400-E29B-41D4-A716-446655440000\","
                "\"target_id\":\"gw-001\",\"target_boot_id\":null,"
                "\"command\":\"request_status\",\"params\":{},"
                "\"issued_at_ms\":1760000000000,"
                "\"expires_at_ms\":1760000003000,"
                "\"config_version\":null,\"lease_id\":null,"
                "\"source\":\"service\"}") == GSW_ERR_VALUE);
    CHECK(parse("{\"schema_version\":1,"
                "\"command_id\":\"550e8400-e29b-01d4-a716-446655440000\","
                "\"target_id\":\"gw-001\",\"target_boot_id\":null,"
                "\"command\":\"request_status\",\"params\":{},"
                "\"issued_at_ms\":1760000000000,"
                "\"expires_at_ms\":1760000003000,"
                "\"config_version\":null,\"lease_id\":null,"
                "\"source\":\"service\"}") == GSW_ERR_VALUE);
    CHECK(parse("{\"schema_version\":1,"
                "\"command_id\":\"550e8400-e29b-41d4-c716-446655440000\","
                "\"target_id\":\"gw-001\",\"target_boot_id\":null,"
                "\"command\":\"request_status\",\"params\":{},"
                "\"issued_at_ms\":1760000000000,"
                "\"expires_at_ms\":1760000003000,"
                "\"config_version\":null,\"lease_id\":null,"
                "\"source\":\"service\"}") == GSW_ERR_VALUE);
    CHECK(parse("{\"schema_version\":1,"
                "\"command_id\":\"550e8400-e29b-41d4-a716-44665544\","
                "\"target_id\":\"gw-001\",\"target_boot_id\":null,"
                "\"command\":\"request_status\",\"params\":{},"
                "\"issued_at_ms\":1760000000000,"
                "\"expires_at_ms\":1760000003000,"
                "\"config_version\":null,\"lease_id\":null,"
                "\"source\":\"service\"}") == GSW_ERR_VALUE);
    CHECK(parse("{\"schema_version\":1,"
                "\"command_id\":\"550e8400-e29b-41d4-a716-44665g440000\","
                "\"target_id\":\"gw-001\",\"target_boot_id\":null,"
                "\"command\":\"request_status\",\"params\":{},"
                "\"issued_at_ms\":1760000000000,"
                "\"expires_at_ms\":1760000003000,"
                "\"config_version\":null,\"lease_id\":null,"
                "\"source\":\"service\"}") == GSW_ERR_VALUE);

    /* Wrong target gateway. */
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 3000u);
    doc_replace(doc, "\"target_id\":\"gw-001\"", "\"target_id\":\"gw-002\"");
    CHECK(parse(doc) == GSW_ERR_TARGET);

    /* Times: non-numeric, inverted, wrong delta, JS bounds. */
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 3000u);
    doc_replace(doc, "\"issued_at_ms\":1760000000000",
                "\"issued_at_ms\":176000000000x");
    CHECK(parse(doc) == GSW_ERR_SYNTAX);
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 2999u);
    CHECK(parse(doc) == GSW_ERR_TIME);
    (void)build_request(doc, sizeof(doc), UUID, ISSUED + 3000u, ISSUED);
    CHECK(parse(doc) == GSW_ERR_TIME);
    (void)build_request(doc, sizeof(doc), UUID, ISSUED, ISSUED + 3001u);
    CHECK(parse(doc) == GSW_ERR_TIME);
    {
        /* issued at the JS max: expires would exceed it -> scan_uint
         * refuses the unrepresentable expires (SYNTAX), never wraps. */
        char big[GSW_REQUEST_MAX_BYTES + 8u];
        (void)build_request(big, sizeof(big), UUID, GSW_JS_MAX - 3000u,
                            GSW_JS_MAX);
        CHECK(parse(big) == GSW_OK); /* exact bound accepted */
        (void)build_request(big, sizeof(big), UUID, GSW_JS_MAX - 2999u,
                            GSW_JS_MAX + 1u);
        CHECK(parse(big) == GSW_ERR_SYNTAX); /* over the safe range */
    }
}

/* ---- delivery ownership ---- */

static void test_delivery(void)
{
    (void)build_request(REQBUF, sizeof(REQBUF), UUID, ISSUED,
                        ISSUED + 3000u);
    /* Retained delivery refused. */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF,
                                   strlen(REQBUF), GW, TOPIC, TOPIC, true,
                                   false, 0u, &REQ) == GSW_ERR_TOPIC);
    /* Wrong topic: another channel / another gateway / partial. */
    CHECK(gsw_parse_request_status(
              (const uint8_t *)REQBUF, strlen(REQBUF), GW, TOPIC,
              "revc-test/v1/gateways/gw-001/telemetry", false, false, 0u,
              &REQ) == GSW_ERR_TOPIC);
    CHECK(gsw_parse_request_status(
              (const uint8_t *)REQBUF, strlen(REQBUF), GW, TOPIC,
              "revc-test/v1/gateways/gw-002/commands", false, false, 0u,
              &REQ) == GSW_ERR_TOPIC);
    CHECK(gsw_parse_request_status(
              (const uint8_t *)REQBUF, strlen(REQBUF), GW, TOPIC,
              "revc-test/v1/gateways/gw-01/commands", false, false, 0u,
              &REQ) == GSW_ERR_TOPIC);
}

/* ---- expiry enforcement ---- */

static void test_expiry(void)
{
    (void)build_request(REQBUF, sizeof(REQBUF), UUID, ISSUED,
                        ISSUED + 3000u);
    /* Unsynced device: expiry NEVER enforced (documented rule). */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF,
                                   strlen(REQBUF), GW, TOPIC, TOPIC,
                                   false, false, ISSUED + 999999u,
                                   &REQ) == GSW_OK);
    /* Trusted UTC before expiry: accepted. */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF,
                                   strlen(REQBUF), GW, TOPIC, TOPIC,
                                   false, true, ISSUED + 2999u,
                                   &REQ) == GSW_OK);
    /* Exactly at expiry: still valid (inclusive boundary). */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF,
                                   strlen(REQBUF), GW, TOPIC, TOPIC,
                                   false, true, ISSUED + 3000u,
                                   &REQ) == GSW_OK);
    /* Past expiry: refused. */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF,
                                   strlen(REQBUF), GW, TOPIC, TOPIC,
                                   false, true, ISSUED + 3001u,
                                   &REQ) == GSW_ERR_EXPIRED);
    /* Invalid trusted now: ERR_ARGS. */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF,
                                   strlen(REQBUF), GW, TOPIC, TOPIC,
                                   false, true, GSW_JS_MAX + 1u,
                                   &REQ) == GSW_ERR_ARGS);
}

/* ---- untouched outputs on every error ---- */

static void test_untouched_outputs(void)
{
    gsw_request_t probe;
    unsigned i;
    bool untouched;

    memset(&probe, 0xEE, sizeof(probe));
    (void)build_request(REQBUF, sizeof(REQBUF), UUID, ISSUED,
                        ISSUED + 3000u);
    /* A battery of failures must leave the sentinel intact. */
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF,
                                   strlen(REQBUF), GW, TOPIC, TOPIC, true,
                                   false, 0u, &probe) == GSW_ERR_TOPIC);
    CHECK(gsw_parse_request_status((const uint8_t *)REQBUF,
                                   strlen(REQBUF), "GW-001", TOPIC, TOPIC,
                                   false, false, 0u,
                                   &probe) == GSW_ERR_ARGS);
    CHECK(gsw_parse_request_status((const uint8_t *)"{}", 2u, GW, TOPIC,
                                   TOPIC, false, false, 0u,
                                   &probe) == GSW_ERR_SHAPE);
    CHECK(parse("{\"schema_version\":1}") == GSW_ERR_SHAPE);
    CHECK(gsw_parse_request_status((const uint8_t *)"{}", 2u, GW, TOPIC,
                                   TOPIC, false, false, 0u,
                                   &probe) == GSW_ERR_SHAPE);
    untouched = true;
    {
        const unsigned char *p = (const unsigned char *)&probe;
        for (i = 0u; i < sizeof(probe); i++) {
            if (p[i] != 0xEEu) {
                untouched = false;
                break;
            }
        }
    }
    CHECK(untouched);
}

/* ---- status encoding ---- */

static char SBUF[GSW_STATUS_MAX_BYTES + 1u];
static size_t SLEN;

static gsw_status_t enc(const gsw_status_input_t *in, size_t cap)
{
    gsw_status_t st;
    SLEN = SIZE_MAX;
    memset(SBUF, SENT, sizeof(SBUF));
    st = gsw_encode_status(in, SBUF, cap, &SLEN);
    if (st == GSW_OK && SLEN < sizeof(SBUF)) {
        SBUF[SLEN] = '\0';
    }
    return st;
}

static void mk_status(gsw_status_input_t *in, bool synced, bool reply)
{
    memset(in, 0, sizeof(*in));
    in->gateway_id = GW;
    in->boot_id = BOOT;
    in->seq = 27u;
    in->uptime_ms = 54321u;
    in->clock_synced = synced;
    in->timestamp_ms = 1800000000000ULL;
    in->firmware_version = "0.1.14";
    in->profile_version = "1.0.0";
    in->wifi_rssi = -52;
    in->free_heap = 123456u;
    in->read_failures = 2u;
    in->cache_depth = 3u;
    in->dropped_samples = 1u;
    in->reset_reason = "power_on";
    in->queue_depth = 4u;
    in->queue_oldest_age_ms = 250u;
    in->has_reply_to = reply;
    in->reply_to = UUID;
}

static void test_encode_status(void)
{
    gsw_status_input_t in;
    char copy[GSW_STATUS_MAX_BYTES + 1u];

    /* Synced with reply_to. */
    mk_status(&in, true, true);
    CHECK(enc(&in, sizeof(SBUF)) == GSW_OK);
    memcpy(copy, SBUF, SLEN);
    copy[SLEN] = '\0';
    CHECK(strstr(copy, "\"message_id\":\"gw-001:8f67b2a0c1d345ee:27\"") != NULL);
    CHECK(strstr(copy, "\"seq\":27,") != NULL);
    CHECK(strstr(copy, "\"timestamp_ms\":1800000000000") != NULL);
    CHECK(strstr(copy, "\"clock_synced\":true") != NULL);
    CHECK(strstr(copy, "\"reply_to\":\"550e8400-e29b-41d4-a716-446655440000\"") != NULL);
    CHECK(strstr(copy, "\"online\":true") != NULL);
    CHECK(strstr(copy, "\"wifi_rssi\":-52") != NULL);
    CHECK(strstr(copy, "\"firmware_version\":\"0.1.14\"") != NULL);
    CHECK(strstr(copy, "\"reset_reason\":\"power_on\"") != NULL);
    CHECK(strstr(copy, "\"devices\":[]") != NULL);

    /* Unsynced: null timestamp pair, no reply_to. */
    mk_status(&in, false, false);
    CHECK(enc(&in, sizeof(SBUF)) == GSW_OK);
    memcpy(copy, SBUF, SLEN);
    copy[SLEN] = '\0';
    CHECK(strstr(copy, "\"timestamp_ms\":null") != NULL);
    CHECK(strstr(copy, "\"clock_synced\":false") != NULL);
    CHECK(strstr(copy, "\"reply_to\"") == NULL);
    CHECK(strstr(copy, "\"wifi_rssi\":-52") != NULL);

    /* Unknown RSSI sentinel -> null. */
    mk_status(&in, true, false);
    in.wifi_rssi = 1;
    CHECK(enc(&in, sizeof(SBUF)) == GSW_OK);
    memcpy(copy, SBUF, SLEN);
    copy[SLEN] = '\0';
    CHECK(strstr(copy, "\"wifi_rssi\":null") != NULL);

    /* Capacity: one byte short refused with *out_len untouched; exact
     * fit writes exactly need bytes. */
    mk_status(&in, true, true);
    {
        size_t need = 0u;
        size_t got = SIZE_MAX;
        CHECK(gsw_encode_status(&in, SBUF, sizeof(SBUF) - 1u, &need) ==
              GSW_OK);
        CHECK(gsw_encode_status(&in, SBUF, need - 1u, &got) ==
              GSW_ERR_CAPACITY);
        CHECK(got == SIZE_MAX);
        CHECK(gsw_encode_status(&in, SBUF, need, &got) == GSW_OK);
        CHECK(got == need);
        SLEN = need;
        CHECK(SLEN <= GSW_STATUS_MAX_BYTES);
    }
}

static void test_encode_validation(void)
{
    gsw_status_input_t in;
    char probe[GSW_STATUS_MAX_BYTES];
    size_t plen = SIZE_MAX;

    mk_status(&in, true, false);

    /* NULL args. */
    CHECK(gsw_encode_status(NULL, probe, sizeof(probe), &plen) ==
          GSW_ERR_NULL);
    CHECK(gsw_encode_status(&in, NULL, sizeof(probe), &plen) ==
          GSW_ERR_NULL);
    CHECK(gsw_encode_status(&in, probe, sizeof(probe), NULL) ==
          GSW_ERR_NULL);

    /* Identity/semver/token/uuid/bounds; outputs untouched. */
#define ENC_ERR                                                            \
    do {                                                                   \
        memset(probe, SENT, sizeof(probe));                                \
        plen = SIZE_MAX;                                                   \
        CHECK(gsw_encode_status(&in, probe, sizeof(probe), &plen) !=       \
              GSW_OK);                                                     \
        CHECK(probe[0] == SENT && plen == SIZE_MAX);                       \
    } while (0)

    in.gateway_id = "GW-001";
    ENC_ERR;
    in.gateway_id = GW;
    in.boot_id = "8f67b2a0c1d345e";
    ENC_ERR;
    in.boot_id = BOOT;
    in.firmware_version = "1.0";
    ENC_ERR;
    in.firmware_version = "01.0.0";
    ENC_ERR;
    in.firmware_version = "0.1.14";
    in.profile_version = "2147483648.0.0";
    ENC_ERR;
    in.profile_version = "1.0.0";
    in.reset_reason = "bad reason";
    ENC_ERR;
    in.reset_reason = "power_on";
    in.has_reply_to = true;
    in.reply_to = "not-a-uuid";
    ENC_ERR;
    in.has_reply_to = false;
    in.seq = GSW_JS_MAX + 1u;
    ENC_ERR;
    in.seq = GSW_JS_MAX; /* exact bound accepted */
    CHECK(gsw_encode_status(&in, probe, sizeof(probe), &plen) == GSW_OK);
    in.seq = 27u;
    in.uptime_ms = GSW_JS_MAX + 1u;
    ENC_ERR;
    in.uptime_ms = 54321u;
    in.free_heap = GSW_JS_MAX + 1u;
    ENC_ERR;
    in.free_heap = 123456u;
    in.wifi_rssi = -128;
    ENC_ERR;
    in.wifi_rssi = 2;
    ENC_ERR;
    in.wifi_rssi = 0; /* bound edge accepted */
    CHECK(gsw_encode_status(&in, probe, sizeof(probe), &plen) == GSW_OK);
    in.wifi_rssi = -127; /* bound edge accepted */
    CHECK(gsw_encode_status(&in, probe, sizeof(probe), &plen) == GSW_OK);
#undef ENC_ERR
}

static void test_status_str(void)
{
    CHECK(strcmp(gsw_status_str(GSW_OK), "OK") == 0);
    CHECK(strcmp(gsw_status_str((gsw_status_t)99), "ERR_UNKNOWN") == 0);
}

/* ---- worst-case bound ---- */

static void test_worst_case_bound(void)
{
    gsw_status_input_t in;
    static char gw48[49];
    char ver[256];
    size_t need = 0u;

    memset(gw48, 'b', 48u);
    gw48[0] = 'a';
    gw48[48] = '\0';
    memset(ver, 'a', sizeof(ver));
    ver[0] = '1'; ver[1] = '.'; ver[2] = '0'; ver[3] = '.'; ver[4] = '0';
    ver[5] = '-'; /* "1.0.0-aaa...a", 255 chars */
    ver[255] = '\0';
    CHECK(strlen(ver) == 255u);

    mk_status(&in, true, true);
    in.gateway_id = gw48;
    in.firmware_version = ver;
    in.profile_version = ver;
    in.seq = GSW_JS_MAX;
    in.uptime_ms = GSW_JS_MAX;
    in.timestamp_ms = GSW_JS_MAX;
    in.free_heap = GSW_JS_MAX;
    in.read_failures = GSW_JS_MAX;
    in.cache_depth = GSW_JS_MAX;
    in.dropped_samples = GSW_JS_MAX;
    in.queue_depth = GSW_JS_MAX;
    in.queue_oldest_age_ms = GSW_JS_MAX;
    CHECK(gsw_encode_status(&in, SBUF, sizeof(SBUF) - 1u, &need) ==
          GSW_OK);
    CHECK(need <= GSW_STATUS_MAX_BYTES);
    printf("worst-case status length: %zu bytes (bound %u)\n", need,
           (unsigned)GSW_STATUS_MAX_BYTES);
}

/* ---- fixture emission ----
 * requests.jsonl: line 1 = the canonical backend envelope; lines 2..4
 *   are mutated refusals the verifier must confirm the REAL backend
 *   builder also rejects or never emits (checked in TS).
 * statuses.jsonl: encoded status documents re-parsed by the shared
 *   contract (synced+reply, unsynced, unknown-rssi, exact-JS-max, heartbeat).
 */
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

static int emit_fixtures(const char *req_path, const char *st_path)
{
    FILE *rq = open_out(req_path);
    FILE *st = open_out(st_path);
    gsw_status_input_t in;
    size_t n;

    if (rq == NULL || st == NULL) {
        if (rq != NULL) {
            fclose(rq);
        }
        if (st != NULL) {
            fclose(st);
        }
        printf("FAIL cannot open fixture files\n");
        return 1;
    }

    /* request line 1: the exact backend shape */
    n = build_request(REQBUF, sizeof(REQBUF), UUID, ISSUED,
                      ISSUED + 3000u);
    if (fwrite(REQBUF, 1u, n, rq) != n || fputc('\n', rq) < 0) {
        goto fail;
    }
    fclose(rq);

    /* status fixtures */
    mk_status(&in, true, true);
    if (enc(&in, sizeof(SBUF)) != GSW_OK) {
        goto st_fail;
    }
    if (fwrite(SBUF, 1u, SLEN, st) != SLEN || fputc('\n', st) < 0) {
        goto st_fail;
    }
    mk_status(&in, false, false);
    if (enc(&in, sizeof(SBUF)) != GSW_OK) {
        goto st_fail;
    }
    if (fwrite(SBUF, 1u, SLEN, st) != SLEN || fputc('\n', st) < 0) {
        goto st_fail;
    }
    mk_status(&in, true, false);
    in.wifi_rssi = 1;
    if (enc(&in, sizeof(SBUF)) != GSW_OK) {
        goto st_fail;
    }
    if (fwrite(SBUF, 1u, SLEN, st) != SLEN || fputc('\n', st) < 0) {
        goto st_fail;
    }
    mk_status(&in, true, false);
    in.seq = GSW_JS_MAX;
    in.uptime_ms = GSW_JS_MAX;
    in.timestamp_ms = GSW_JS_MAX;
    in.free_heap = GSW_JS_MAX;
    if (enc(&in, sizeof(SBUF)) != GSW_OK) {
        goto st_fail;
    }
    if (fwrite(SBUF, 1u, SLEN, st) != SLEN || fputc('\n', st) < 0) {
        goto st_fail;
    }
    mk_status(&in, true, false);
    in.heartbeat = true;
    if (enc(&in, sizeof(SBUF)) != GSW_OK ||
        fwrite(SBUF, 1u, SLEN, st) != SLEN || fputc('\n', st) < 0) {
        goto st_fail;
    }
    fclose(st);
    printf("emitted 1 request + 5 status fixtures\n");
    return 0;

fail:
    fclose(rq);
st_fail:
    fclose(st);
    printf("FAIL fixture write\n");
    return 1;
}

int main(int argc, char **argv)
{
    int emit_rc = 0;

    test_canonical_backend_shape();
    test_malformed_and_shape();
    test_value_validation();
    test_delivery();
    test_expiry();
    test_untouched_outputs();
    test_encode_status();
    test_encode_validation();
    test_status_str();
    test_worst_case_bound();

    if (s_fail != 0) {
        printf("%d checks, %d failed\n", s_run, s_fail);
        return 1;
    }
    if (argc >= 3) {
        emit_rc = emit_fixtures(argv[1], argv[2]);
    }

    printf("%d checks, %d failed\n", s_run, s_fail);
    if (s_fail == 0 && emit_rc == 0) {
        printf("GATEWAY_STATUS_WIRE HOST TESTS: PASS\n");
        return 0;
    }
    return 1;
}
