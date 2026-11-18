/*
 * sensor_profile - deterministic per-endpoint decoders for the five M1
 * sensor endpoints (design §4.3 endpoint plan, §5.2 decode table of
 * 系统设计文档.md): mt_light, tastek_th, co2_u16_candidate and
 * mt40_soil_candidate. The FC03 wire exchange itself lives in
 * modbus_rtu.h; this module turns already-parsed registers into samples.
 *
 * Portability contract: no ESP-IDF calls, no allocation, no I/O, no
 * global mutable state. The caller owns one sensor_profile_t per
 * endpoint; every function is a pure function of its arguments, so two
 * endpoints with the SAME station address on different bus channels can
 * never share state (workplan A02). Late-frame isolation happens in the
 * caller before frames are decoded — bytes alone cannot attribute a
 * frame to a transaction (see modbus_rtu.h).
 *
 * Register maps (wire, zero-based, big-endian; §5.2):
 *   mt_light   FC03 0x000A x1: U16; FFFF invalid; range 0x0030 -> raw lx,
 *              0x0031 -> raw*10 lx. Per-endpoint FC42 params REQUIRED:
 *              range 0x0045 in {0x0030,0x0031}, correction 0x0044 in
 *              500..1500. The correction is a feature-verification value
 *              ONLY and is never multiplied into the reading; the range
 *              multiplier is never guessed from readings.
 *   tastek_th  FC03 0x0000 x2: word0 humidity U16/10 %RH (0..100%),
 *              word1 temperature int16/10 ℃.
 *   co2_u16_candidate FC03 0x0000 x1: U16 ppm with a configurable
 *              software bound 0..limit (limit <= 10000 ppm; the bound is
 *              NOT a vendor range). Stays candidate until model, range
 *              and calibration are confirmed.
 *   mt40_soil_candidate FC03 0x0002 x2: word0 moisture U16/10 %
 *              (0..100%), word1 candidate temperature int16/10 ℃
 *              (protected -40..80 ℃). Stays candidate until model and
 *              negative-temp encoding are confirmed.
 *
 * int16 decode (§5.2): word >= 0x8000 -> subtract 65536 before scaling.
 * Ownership: profiles and outputs are caller-owned; functions never
 * retain pointers. Failure paths never produce a valid sample
 * (sample.valid stays false, fields cleared).
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_SENSOR_PROFILE_H
#define FW_SENSOR_PROFILE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ---- drivers (design §5.2) ---- */

typedef enum {
    SENSOR_DRIVER_MT_LIGHT = 0,        /* HongRuan MT illuminance */
    SENSOR_DRIVER_TASTEK_TH,           /* Tastek air temp/humidity */
    SENSOR_DRIVER_CO2_U16_CANDIDATE,   /* CO2, manual candidate */
    SENSOR_DRIVER_MT40_SOIL_CANDIDATE, /* soil temp/moisture, candidate */
} sensor_driver_id_t;

/* Confirmation level per §5.2; candidate endpoints keep the candidate
 * mark until real model/range/calibration evidence lands (W5). */
typedef enum {
    SENSOR_CONFIRM_BOUND = 0,     /* tastek_th: bound to documented protocol */
    SENSOR_CONFIRM_FEATURE_MATCH, /* mt_light: matched by protocol features */
    SENSOR_CONFIRM_CANDIDATE,     /* co2 / soil: manual candidate */
} sensor_confidence_t;

typedef enum {
    SENSOR_OK = 0,
    SENSOR_ERR_NULL,       /* required pointer was NULL */
    SENSOR_ERR_ARGS,       /* bad driver/count/channel/addr/param value */
    SENSOR_PARAMS_UNKNOWN, /* mt_light endpoint params not yet validated */
    SENSOR_OUT_OF_RANGE,   /* protection/software bound violated */
    SENSOR_SENTINEL,       /* vendor invalid marker (light raw 0xFFFF) */
} sensor_status_t;

/* Sample field bitmask (units per §1/§5.2). */
#define SENSOR_FIELD_TEMP     0x01u /* temp_c_x10 valid, unit ℃ */
#define SENSOR_FIELD_HUMIDITY 0x02u /* rh_x10 valid, unit %RH (soil: moisture %) */
#define SENSOR_FIELD_LIGHT    0x04u /* lux valid, unit lx */
#define SENSOR_FIELD_CO2      0x08u /* co2_ppm valid, unit ppm */

typedef struct {
    bool valid;              /* true only when quality == SENSOR_OK */
    bool candidate;          /* driver is SENSOR_CONFIRM_CANDIDATE (co2/soil) */
    sensor_status_t quality; /* detailed classification of this decode */
    uint8_t fields;          /* SENSOR_FIELD_* bits of the values below */
    uint32_t lux;            /* light, lx */
    uint16_t co2_ppm;        /* CO2, ppm */
    uint16_t rh_x10;         /* humidity/moisture, %RH/% ×10 */
    int16_t temp_c_x10;      /* temperature, ℃ ×10 (signed) */
} sensor_sample_t;

/* Per-endpoint profile: caller-owned, one per endpoint, never shared. */
typedef struct {
    uint8_t channel; /* bus channel 1..3 == J7/J9/J11 (design §4.2) */
    uint8_t addr;    /* station address 1..247 */
    sensor_driver_id_t driver;
    sensor_confidence_t confidence;
    uint16_t start_reg; /* FC03 start register (wire, zero-based) */
    uint16_t reg_count; /* FC03 register count, 1 or 2 */
    union {
        struct {
            bool have_range;       /* 0x0045 validated for THIS endpoint */
            bool have_correction;  /* 0x0044 validated for THIS endpoint */
            bool params_valid;     /* both above; gates all light decoding */
            uint16_t range_code;   /* 0x0030 raw lx or 0x0031 raw*10 lx */
            uint16_t correction;   /* 500..1500, verify-only, never applied */
        } mt_light;
        struct {
            uint16_t limit_ppm; /* software bound, decode valid iff <= limit */
        } co2;
    } u;
} sensor_profile_t;

/* ---- profile construction (deterministic; return 0 ok, -1 bad args:
 * channel not 1..3, addr not 1..247, co2 limit > 10000) ---- */

int sensor_profile_init_light(sensor_profile_t *p, uint8_t channel, uint8_t addr);
int sensor_profile_init_tastek(sensor_profile_t *p, uint8_t channel, uint8_t addr);
/* co2_limit_ppm: software bound, must be <= 10000 (design default 10000). */
int sensor_profile_init_co2(sensor_profile_t *p, uint8_t channel, uint8_t addr,
                            uint16_t co2_limit_ppm);
int sensor_profile_init_soil(sensor_profile_t *p, uint8_t channel, uint8_t addr);

/* Feed one validated MT FC42 parameter value into a light endpoint's own
 * profile. param_reg is MODBUS_MT_REG_RANGE (0x0045, value 0x0030/0x0031)
 * or MODBUS_MT_REG_CORRECTION (0x0044, value 500..1500); anything else is
 * SENSOR_ERR_ARGS. An INVALID value clears that parameter's flag (§5.2:
 * parameter failure stays unknown — a stale validated value must not
 * survive contradicting device output). params_valid is recomputed from
 * the two flags after every call. Other drivers: SENSOR_ERR_ARGS. */
sensor_status_t sensor_profile_light_param(sensor_profile_t *p,
                                           uint16_t param_reg, uint16_t value);

/* Decode parsed FC03 registers into out. The number of words a driver
 * reads is FIXED by design (§5.2): mt_light and co2 read 1 word,
 * tastek_th and soil read 2. Both the profile's declared reg_count AND
 * the provided reg_count must equal that fixed count — a profile copy
 * whose metadata was mutated (e.g. a Tastek profile declaring one word)
 * is rejected, never trusted for indexing. Exactly the fixed count of
 * registers is expected, as delivered by modbus_parse_fc03_rsp on
 * MODBUS_OK. All of *out is always written; on any non-OK result
 * fields == 0 and valid == false, so an invalid value can never become
 * a valid sample. Quality SENSOR_OK with candidate == true is a usable
 * but unconfirmed candidate sample (co2 / soil). */
sensor_status_t sensor_profile_decode(const sensor_profile_t *p,
                                      const uint16_t *regs, size_t reg_count,
                                      sensor_sample_t *out);

/* Stable human-readable names for logs/tests (never NULL). */
const char *sensor_driver_str(sensor_driver_id_t d);
const char *sensor_status_str(sensor_status_t s);

#ifdef __cplusplus
}
#endif

#endif /* FW_SENSOR_PROFILE_H */
