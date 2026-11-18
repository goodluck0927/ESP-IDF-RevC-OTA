/*
 * telemetry_json - bounded C17 encoding of one valid acquisition sample
 * into the exact W1 GatewayTelemetry JSON wire shape of
 * packages/contracts/src/telemetry.ts (design 系统设计文档.md §5.2/§6.1-
 * §6.3, docs/project-status.md). Scope: pure bounded formatting of a
 * validated bus_task_sample_t plus caller-supplied capture-envelope
 * metadata. No heap, no I/O, no clock, no queue mutation, no networking,
 * no invented fields, no locale dependence. The output is exactly the
 * contract's fields in §6.3 order — nothing is added or removed.
 *
 * INPUT OWNERSHIP (narrow API):
 *   - meta: TRUSTED caller inputs — gateway_id (source_id,
 *     /^[a-z0-9][a-z0-9-]{0,47}$/), boot_id (16 lowercase hex), the GLOBAL
 *     boot sequence (seq; the bus_task per-endpoint sample->seq is NEVER
 *     encoded), profile_version (SemVer 2.0.0, <= 255 chars, numeric core
 *     components <= 2^31-1), the clock validation flag plus the matching
 *     capture UTC (timestamp_ms used only when clock_synced; the wire
 *     value is null with clock_synced=false), and the replayed flag;
 *   - sample: one VALID bus_task_sample_t (sample.valid && quality ==
 *     SENSOR_OK) of the fixed five-endpoint map (§4.3). Identity
 *     (endpoint/channel/addr/driver), candidate provenance, fields mask,
 *     raw word count and integer bounds are re-validated here; a mismatch
 *     is rejected, never "repaired". Candidate endpoints always encode
 *     their candidate profile IDs (co2_u16_candidate /
 *     mt40_soil_candidate) — provenance is never promoted.
 *
 * ENCODING CONTRACT:
 *   - values/quality carry the §6.3 field names (temperature, humidity,
 *     illuminance, co2, soil_temperature, soil_moisture). illuminance and
 *     co2 are JSON integers; the x10 fields (temperature/humidity/soil_*)
 *     are fixed-tenth decimal with EXPLICIT sign and exactly one fraction
 *     digit (234 -> "23.4", -102 -> "-10.2", -1 -> "-0.1", 0 -> "0.0"),
 *     produced digit-by-digit with no stdio and no locale influence;
 *   - uptime_ms is the sample's monotonic captured_ms (capture instant);
 *     completed_ms and sample->seq are transport-side and never encoded;
 *   - message_id is recomputed as "<source_id>:<boot_id>:<seq>";
 *   - replayed changes ONLY the final "replayed" literal: encoding the
 *     same sample+meta with replayed=true reproduces identical capture
 *     metadata (message_id, seq, timestamps, values, ...), matching
 *     §6.3/telemetry.ts canonicalTelemetrySample which excludes replayed;
 *   - all integer outputs are within the JS safe-integer range 2^53-1 and
 *     sample_interval_ms is within the W1 range 100..60000;
 *   - validated string charsets are JSON-safe (no escapes are ever
 *     needed; the writer defensively rejects them anyway).
 *
 * OUTPUT CONTRACT:
 *   - on TELEMETRY_JSON_OK the buffer holds exactly *out_len ASCII bytes
 *     (NOT NUL-terminated) and *out_len <= out_cap;
 *   - on ANY error the buffer contents and *out_len are UNTOUCHED — the
 *     encoder measures first and only then writes, so no partial JSON is
 *     ever produced;
 *   - TELEMETRY_JSON_ERR_CAPACITY means the JSON is valid but out_cap is
 *     smaller than the encoded length; retry with a larger buffer (any
 *     size >= TELEMETRY_JSON_MAX_BYTES is always sufficient for every
 *     valid input).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_TELEMETRY_JSON_H
#define FW_TELEMETRY_JSON_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "bus_task.h" /* bus_task_sample_t / sensor_sample_t (type input) */

#ifdef __cplusplus
extern "C" {
#endif

/* Sufficient output bound for every valid input (proven by the harness). */
#define TELEMETRY_JSON_MAX_BYTES 1280u

/* JS Number.MAX_SAFE_INTEGER (2^53-1) — every encoded integer stays within
 * this bound so Node/TS parsers read exact values (telemetry.ts MAX). */
#define TELEMETRY_JSON_JS_MAX 9007199254740991ULL

#define TELEMETRY_JSON_BOOT_ID_LEN 16u
#define TELEMETRY_JSON_INTERVAL_MIN_MS 100u   /* W1 sample_interval_ms */
#define TELEMETRY_JSON_INTERVAL_MAX_MS 60000u

typedef enum {
    TELEMETRY_JSON_OK = 0,
    TELEMETRY_JSON_ERR_NULL,     /* required pointer argument was NULL */
    TELEMETRY_JSON_ERR_META,     /* bad gateway_id / boot_id / seq /
                                  * profile_version / timestamp bound */
    TELEMETRY_JSON_ERR_SAMPLE,   /* sample not valid or inconsistent with
                                  * the fixed map: identity, candidate
                                  * provenance, fields, registers,
                                  * intervals, JS safe-integer bounds */
    TELEMETRY_JSON_ERR_CAPACITY, /* out_cap < encoded length; buffer and
                                  * *out_len untouched */
} telemetry_json_status_t;

/* Stable human-readable name (never NULL). */
const char *telemetry_json_status_str(telemetry_json_status_t st);

/* Caller-supplied capture-envelope metadata (see INPUT OWNERSHIP above). */
typedef struct {
    const char *gateway_id;      /* source_id; ^[a-z0-9][a-z0-9-]{0,47}$ */
    const char *boot_id;         /* 16 lowercase hex */
    uint64_t seq;                /* GLOBAL boot sequence, <= 2^53-1;
                                  * never the bus_task per-endpoint seq */
    const char *profile_version; /* SemVer 2.0.0, <= 255 chars */
    bool clock_synced;
    uint64_t timestamp_ms;       /* capture UTC; read only when
                                  * clock_synced (wire null otherwise) */
    bool replayed;
} telemetry_json_meta_t;

/* Encode one valid sample as compact JSON (see OUTPUT CONTRACT). */
telemetry_json_status_t telemetry_json_encode(const telemetry_json_meta_t *meta,
                                              const bus_task_sample_t *sample,
                                              char *out, size_t out_cap,
                                              size_t *out_len);

#ifdef __cplusplus
}
#endif

#endif /* FW_TELEMETRY_JSON_H */