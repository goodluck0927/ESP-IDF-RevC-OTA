/*
 * gateway_status_wire - portable C17 W4 request_status wire contract
 * (design 系统设计文档.md §6.2/§7/§8.1/§9.3, spec
 * .orca-worker-specs/20261118-m1-kickoff/w4-c3-mqtt-status.md).
 *
 * SCOPE: the READ-ONLY device half of the request_status boot challenge.
 *
 *   1. gsw_parse_request_status(): a bounded, strict, exact-shape parser
 *      for the canonical service command envelope exactly as the real
 *      backend builds it (apps/monitor-server/src/gateway-mqtt-session.ts
 *      buildRequestStatusCommand). It accepts ONLY:
 *        {"schema_version":1,"command_id":"<uuid>","target_id":"<gw>",
 *         "target_boot_id":null,"command":"request_status","params":{},
 *         "issued_at_ms":<n>,"expires_at_ms":<n>,"config_version":null,
 *         "lease_id":null,"source":"service"}
 *      - EXACTLY these 12 keys, each required: a missing key, a duplicate
 *        key, an unknown key, wrong literal values, non-null
 *        target_boot_id/config_version/lease_id, non-empty params, a
 *        non-"request_status" command, a non-"service" source, an
 *        invalid/canonical-form UUID (RFC 9562 lowercase hex, version
 *        1-8, variant 8/9/a/b), a wrong target_id, an invalid time
 *        (negative / > JS safe-integer / expires < issued) or an
 *        issued/expires delta != 3000 ms are ALL rejected with a typed
 *        error. No write/reboot/actuation verb is ever accepted here.
 *      - Topic and retain are CALLER-OWNED metadata: delivery fields
 *        (topic bytes, retain flag) are validated against the exact
 *        expected status/commands route shape the caller supplies; TLS
 *        and broker ACL ownership stay with the caller (§7).
 *      - Expiry enforcement is OPTIONAL and only possible with a
 *        trusted UTC: when the caller supplies has_trusted_utc and a
 *        current UTC within the JS safe range, a payload whose
 *        expires_at_ms is already past is refused (GSW_ERR_EXPIRED);
 *        without a trusted clock the check is SKIPPED and documented as
 *        such (the service separately enforces its authoritative
 *        monotonic 3000 ms match, gateway-mqtt-session.ts §challenge).
 *
 *   2. gsw_encode_status(): bounded measure-then-write encoding of one
 *      ONLINE GatewayStatus document (packages/contracts
 *      parseGatewayStatus shape) for the caller's gateway/boot/seq/
 *      uptime, a UTC-or-null pair (clock_synced false forces
 *      timestamp null), SemVer firmware/profile versions, explicit
 *      bounded diagnostics and an optional reply_to challenge UUID.
 *      devices is encoded as [] when the caller has only a
 *      gateway-level snapshot (device_count 0). The module never
 *      fabricates gauges: every value comes from the caller's input
 *      struct, validated against the shared contract bounds.
 *
 * PORTABILITY: C17, no heap, no I/O, no global mutable state, no
 * locks, no ESP-IDF includes. All output buffers are caller-owned with
 * explicit caps; STRICT measure-then-write (the buffer and *out_len are
 * UNTOUCHED on any error). A dedicated single-purpose lexer validates
 * the request document (the shared mini_json node arena cannot express
 * "reject unknown keys" or duplicate-key detection is parse-time-only
 * for the general case; here the exact 12-key shape is proven without
 * heap by a bespoke strict scanner).
 *
 * INTENTIONAL CANONICAL SUBSET (documented deviations, none widen
 * acceptance): request documents must use the compact canonical byte
 * layout the service produces — literal ASCII tokens true/false/null,
 * plain decimal integers (no exponent/fraction) and strings WITHOUT
 * escape sequences. JSON.stringify of the backend shape always emits
 * exactly this subset, so rejecting the rest never rejects a real
 * backend command while keeping the lexer small, exact and heap-free.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_GATEWAY_STATUS_WIRE_H
#define FW_GATEWAY_STATUS_WIRE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* JS Number.MAX_SAFE_INTEGER (2^53-1) shared bound. */
#define GSW_JS_MAX 9007199254740991ULL

/* Service challenge window (gateway-boot-authority.ts
 * BOOT_CONFIRMATION_WINDOW_MS = 3000): expires - issued must equal it
 * exactly for the canonical request_status envelope. */
#define GSW_CHALLENGE_WINDOW_MS 3000u

/* Bounded input/output sizes. */
#define GSW_REQUEST_MAX_BYTES 512u   /* canonical envelope is ~250 B */
#define GSW_STATUS_MAX_BYTES  1280u  /* sufficient for gateway-level
                                      * status with devices=[] (proven
                                      * by the harness worst case) */
#define GSW_ID_MAX            48u    /* gateway_id len bound (§6.1) */
#define GSW_BOOT_ID_LEN       16u    /* lowercase hex */
#define GSW_SEMVER_MAX        255u   /* shared semver.ts bound */
#define GSW_TOKEN_MAX         64u    /* bounded code (reset_reason) */
#define GSW_UUID_LEN          36u    /* 8-4-4-4-12 canonical form */
#define GSW_TOPIC_MAX         256u   /* caller topic cap */

/* ---- typed results ---- */

typedef enum {
    GSW_OK = 0,
    GSW_ERR_NULL,        /* required pointer argument was NULL */
    GSW_ERR_ARGS,        /* invalid configuration (bounds, empty topic) */
    GSW_ERR_SYNTAX,      /* not canonical compact JSON / bad token */
    GSW_ERR_SHAPE,       /* not exactly the 12-key command object */
    GSW_ERR_DUPLICATE,   /* a key appears twice */
    GSW_ERR_UNKNOWN_KEY, /* a key outside the canonical 12 */
    GSW_ERR_VALUE,       /* wrong literal / bad UUID / bad time */
    GSW_ERR_TARGET,      /* target_id does not match this gateway */
    GSW_ERR_TIME,        /* issued/expires invalid, ordered wrong, or
                          * delta != GSW_CHALLENGE_WINDOW_MS */
    GSW_ERR_TOPIC,       /* delivery topic mismatch / retain set */
    GSW_ERR_EXPIRED,     /* trusted-UTC expiry check failed */
    GSW_ERR_CAPACITY,    /* encode: out_cap < encoded length; buffer
                          * and *out_len untouched */
} gsw_status_t;

const char *gsw_status_str(gsw_status_t st);

/* ---- request parsing (read-only boot challenge) ---- */

typedef struct {
    char command_id[GSW_UUID_LEN + 1u]; /* canonical UUID to echo in
                                         * reply_to */
    uint64_t issued_at_ms;
    uint64_t expires_at_ms;
} gsw_request_t;

/* Parse and fully validate one delivered request_status command.
 *
 *   payload: delivered bytes (NOT required NUL-terminated), len must be
 *       <= GSW_REQUEST_MAX_BYTES (overlong -> GSW_ERR_SYNTAX).
 *   gateway_id: this gateway's identity; the command's target_id must
 *       equal it exactly (GSW_ERR_TARGET otherwise).
 *   expected_commands_topic: this gateway's exact commands topic
 *       (NUL-terminated, <= GSW_TOPIC_MAX). The delivered_topic must
 *       equal it byte-for-byte (GSW_ERR_TOPIC otherwise): a command
 *       arriving on any other topic (telemetry/status/wildcard/other
 *       gateway) is refused. NULL disables the topic check for callers
 *       that own routing proof upstream.
 *   delivered_topic: the topic string the packet arrived on, or NULL
 *       together with expected_commands_topic.
 *   retained: the delivery's retain flag; a retained command delivery
 *       is refused (GSW_ERR_TOPIC) — a challenge must be live.
 *   trusted_utc: optional expiry enforcement. When has_trusted_utc is
 *       true, utc_now_ms is compared against expires_at_ms and an
 *       already-expired challenge is refused (GSW_ERR_EXPIRED). When
 *       false the check is skipped: the device cannot prove wall time
 *       and the SERVICE's monotonic deadline stays authoritative (the
 *       service drops late replies on its own clock).
 *
 * On success *out is filled and GSW_OK returned. On ANY error *out is
 * completely untouched. No state exists and nothing is ever written,
 * rebooted or actuated: this operation is read-only by construction. */
gsw_status_t gsw_parse_request_status(const uint8_t *payload, size_t len,
                                      const char *gateway_id,
                                      const char *expected_commands_topic,
                                      const char *delivered_topic,
                                      bool retained,
                                      bool has_trusted_utc,
                                      uint64_t utc_now_ms,
                                      gsw_request_t *out);

/* ---- status encoding ---- */

typedef struct {
    /* identity (caller-owned, must outlive the call) */
    const char *gateway_id;      /* ^[a-z0-9][a-z0-9-]{0,47}$ */
    const char *boot_id;         /* 16 lowercase hex */
    uint64_t seq;                /* global boot sequence, <= 2^53-1 */
    uint64_t uptime_ms;          /* monotonic, <= 2^53-1 */
    bool clock_synced;
    uint64_t timestamp_ms;       /* read only when clock_synced */
    /* versions (SemVer 2.0.0 <= 255 chars, validated here) */
    const char *firmware_version;
    const char *profile_version;
    /* explicit diagnostics: caller-owned TRUTH, never fabricated */
    int32_t wifi_rssi;           /* -127..0, or 1 = unknown (null) */
    uint64_t free_heap;          /* <= 2^53-1 */
    uint64_t read_failures;      /* <= 2^53-1 */
    uint64_t cache_depth;        /* <= 2^53-1 */
    uint64_t dropped_samples;    /* <= 2^53-1 */
    const char *reset_reason;    /* [A-Za-z0-9_-]{1,64} */
    uint64_t queue_depth;        /* <= 2^53-1 */
    uint64_t queue_oldest_age_ms;/* <= 2^53-1 */
    /* optional challenge correlation */
    bool has_reply_to;
    const char *reply_to;        /* canonical UUID, echoed command_id */
    bool heartbeat;              /* periodic snapshot, mutually exclusive with reply_to */
    /* gateway-level snapshot: no endpoint detail (devices=[]) */
} gsw_status_input_t;

/* Encode one ONLINE GatewayStatus as compact canonical JSON (§6.2/§9.3
 * field set, devices always [] in this gateway-level scope). Strict
 * measure-then-write: on GSW_ERR_CAPACITY or any validation error the
 * buffer contents and *out_len are untouched. On GSW_OK the buffer
 * holds exactly *out_len ASCII bytes (NOT NUL-terminated) and
 * *out_len <= out_cap. Any out_cap >= GSW_STATUS_MAX_BYTES is always
 * sufficient for valid input. */
gsw_status_t gsw_encode_status(const gsw_status_input_t *in, char *out,
                               size_t out_cap, size_t *out_len);

#ifdef __cplusplus
}
#endif

#endif /* FW_GATEWAY_STATUS_WIRE_H */
