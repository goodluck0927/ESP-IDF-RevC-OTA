/*
 * sensor_profile - deterministic per-endpoint sensor decoders; see
 * sensor_profile.h for the register maps, units and failure contracts.
 * Pure functions of caller-owned state: nothing static, nothing shared
 * between endpoints, nothing from the environment.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "sensor_profile.h"

#include <string.h>

#include "modbus_rtu.h" /* MODBUS_MT_REG_*, MODBUS_MT_RANGE_* */

/* int16 word decode per design §5.2: U16 >= 0x8000 -> subtract 65536
 * first, then scale. Written exactly this way to stay portable (no
 * implementation-defined uint16->int16 conversion). */
static int32_t word_to_i32(uint16_t w)
{
    int32_t v = w;
    if (v >= 0x8000) {
        v -= 0x10000;
    }
    return v;
}

static int check_endpoint_args(uint8_t channel, uint8_t addr)
{
    if (channel < 1u || channel > 3u || addr < MODBUS_ADDR_MIN ||
        addr > MODBUS_ADDR_MAX) {
        return -1;
    }
    return 0;
}

static int profile_init(sensor_profile_t *p, uint8_t channel, uint8_t addr,
                        sensor_driver_id_t driver, sensor_confidence_t conf,
                        uint16_t start_reg, uint16_t reg_count)
{
    if (p == NULL || check_endpoint_args(channel, addr) != 0) {
        return -1;
    }
    p->channel = channel;
    p->addr = addr;
    p->driver = driver;
    p->confidence = conf;
    p->start_reg = start_reg;
    p->reg_count = reg_count;
    p->u.mt_light.have_range = false;
    p->u.mt_light.have_correction = false;
    p->u.mt_light.params_valid = false;
    p->u.mt_light.range_code = 0;
    p->u.mt_light.correction = 0;
    return 0;
}

int sensor_profile_init_light(sensor_profile_t *p, uint8_t channel, uint8_t addr)
{
    return profile_init(p, channel, addr, SENSOR_DRIVER_MT_LIGHT,
                        SENSOR_CONFIRM_FEATURE_MATCH, 0x000Au, 1u);
}

int sensor_profile_init_tastek(sensor_profile_t *p, uint8_t channel, uint8_t addr)
{
    return profile_init(p, channel, addr, SENSOR_DRIVER_TASTEK_TH,
                        SENSOR_CONFIRM_BOUND, 0x0000u, 2u);
}

int sensor_profile_init_co2(sensor_profile_t *p, uint8_t channel, uint8_t addr,
                            uint16_t co2_limit_ppm)
{
    if (co2_limit_ppm > 10000u) {
        return -1; /* software bound is configurable only within 0..10000 */
    }
    if (profile_init(p, channel, addr, SENSOR_DRIVER_CO2_U16_CANDIDATE,
                     SENSOR_CONFIRM_CANDIDATE, 0x0000u, 1u) != 0) {
        return -1;
    }
    p->u.co2.limit_ppm = co2_limit_ppm;
    return 0;
}

int sensor_profile_init_soil(sensor_profile_t *p, uint8_t channel, uint8_t addr)
{
    return profile_init(p, channel, addr, SENSOR_DRIVER_MT40_SOIL_CANDIDATE,
                        SENSOR_CONFIRM_CANDIDATE, 0x0002u, 2u);
}

/* Recompute the gate from the two flags: readings are only decodable
 * while BOTH the range and the correction of THIS endpoint are valid. */
static void light_recompute(sensor_profile_t *p)
{
    p->u.mt_light.params_valid =
        p->u.mt_light.have_range && p->u.mt_light.have_correction;
}

sensor_status_t sensor_profile_light_param(sensor_profile_t *p,
                                           uint16_t param_reg, uint16_t value)
{
    bool *flag;

    if (p == NULL) {
        return SENSOR_ERR_NULL;
    }
    if (p->driver != SENSOR_DRIVER_MT_LIGHT) {
        return SENSOR_ERR_ARGS;
    }
    if (param_reg == MODBUS_MT_REG_RANGE) {
        flag = &p->u.mt_light.have_range;
    } else if (param_reg == MODBUS_MT_REG_CORRECTION) {
        flag = &p->u.mt_light.have_correction;
    } else {
        return SENSOR_ERR_ARGS;
    }

    if (param_reg == MODBUS_MT_REG_RANGE) {
        if (value == MODBUS_MT_RANGE_RAW_LX || value == MODBUS_MT_RANGE_RAW10_LX) {
            p->u.mt_light.range_code = value;
            *flag = true;
            light_recompute(p);
            return SENSOR_OK;
        }
    } else { /* MODBUS_MT_REG_CORRECTION */
        if (value >= MODBUS_MT_CORRECTION_MIN &&
            value <= MODBUS_MT_CORRECTION_MAX) {
            p->u.mt_light.correction = value;
            *flag = true;
            light_recompute(p);
            return SENSOR_OK;
        }
    }

    /* Invalid parameter value: stay unknown, never keep a stale validated
     * value that the device just contradicted (§5.2). */
    *flag = false;
    light_recompute(p);
    return SENSOR_ERR_ARGS;
}

static void sample_fail(sensor_sample_t *out, sensor_status_t quality)
{
    /* memset first so even struct padding is deterministic: two decodes
     * of identical input must produce byte-identical samples */
    memset(out, 0, sizeof(*out));
    out->valid = false;
    out->candidate = false;
    out->quality = quality;
    out->fields = 0u;
    out->lux = 0u;
    out->co2_ppm = 0u;
    out->rh_x10 = 0u;
    out->temp_c_x10 = 0;
}

/* The number of words a driver reads is fixed by design §5.2; it is
 * never taken from the caller-mutable profile copy. Returns 0 for an
 * unknown driver so decode can fail closed. */
static uint16_t driver_word_count(sensor_driver_id_t d)
{
    switch (d) {
    case SENSOR_DRIVER_MT_LIGHT:
    case SENSOR_DRIVER_CO2_U16_CANDIDATE:
        return 1u;
    case SENSOR_DRIVER_TASTEK_TH:
    case SENSOR_DRIVER_MT40_SOIL_CANDIDATE:
        return 2u;
    default:
        return 0u;
    }
}

sensor_status_t sensor_profile_decode(const sensor_profile_t *p,
                                      const uint16_t *regs, size_t reg_count,
                                      sensor_sample_t *out)
{
    uint16_t fixed;

    if (p == NULL || regs == NULL || out == NULL) {
        if (out != NULL) {
            sample_fail(out, SENSOR_ERR_NULL);
        }
        return SENSOR_ERR_NULL;
    }
    sample_fail(out, SENSOR_ERR_ARGS);

    /* Defensive: validate BOTH the profile's declared count and the
     * provided count against the driver's fixed word count BEFORE any
     * indexing, so a mutated/inconsistent profile (e.g. a Tastek copy
     * declaring one word) can never widen the read or index past the
     * provided registers. The sample stays invalid on rejection. */
    fixed = driver_word_count(p->driver);
    if (fixed == 0u || p->reg_count != fixed ||
        reg_count != (size_t)fixed) {
        return SENSOR_ERR_ARGS;
    }

    out->candidate = (p->confidence == SENSOR_CONFIRM_CANDIDATE);

    switch (p->driver) {
    case SENSOR_DRIVER_MT_LIGHT: {
        uint32_t raw = regs[0];
        if (!p->u.mt_light.params_valid) {
            /* No per-endpoint range/correction -> nothing decodable:
             * never guess the multiplier from the reading (§5.2). */
            out->quality = SENSOR_PARAMS_UNKNOWN;
            return SENSOR_PARAMS_UNKNOWN;
        }
        if (raw == 0xFFFFu) {
            out->quality = SENSOR_SENTINEL; /* vendor invalid marker */
            return SENSOR_SENTINEL;
        }
        out->lux = (p->u.mt_light.range_code == MODBUS_MT_RANGE_RAW10_LX)
                       ? raw * 10u /* 0x0031: reading is raw*10 lx */
                       : raw;      /* 0x0030: reading is raw lx */
        out->fields = SENSOR_FIELD_LIGHT;
        break;
    }
    case SENSOR_DRIVER_TASTEK_TH: {
        uint16_t rh = regs[0];
        int32_t temp = word_to_i32(regs[1]);
        if (rh > 1000u) { /* protection range 0..100 %RH (§5.2) */
            out->quality = SENSOR_OUT_OF_RANGE;
            return SENSOR_OUT_OF_RANGE;
        }
        out->rh_x10 = rh;
        out->temp_c_x10 = (int16_t)temp;
        out->fields = SENSOR_FIELD_HUMIDITY | SENSOR_FIELD_TEMP;
        break;
    }
    case SENSOR_DRIVER_CO2_U16_CANDIDATE: {
        uint16_t ppm = regs[0];
        if (ppm > p->u.co2.limit_ppm) { /* configurable 0..10000 software
                                         * bound, not a vendor range */
            out->quality = SENSOR_OUT_OF_RANGE;
            return SENSOR_OUT_OF_RANGE;
        }
        out->co2_ppm = ppm;
        out->fields = SENSOR_FIELD_CO2;
        break;
    }
    case SENSOR_DRIVER_MT40_SOIL_CANDIDATE: {
        uint16_t moist = regs[0];
        int32_t temp = word_to_i32(regs[1]);
        if (moist > 1000u) { /* protection range 0..100 % */
            out->quality = SENSOR_OUT_OF_RANGE;
            return SENSOR_OUT_OF_RANGE;
        }
        if (temp < -400 || temp > 800) { /* soil temp -40..80 ℃ (§5.2) */
            out->quality = SENSOR_OUT_OF_RANGE;
            return SENSOR_OUT_OF_RANGE;
        }
        out->rh_x10 = moist;
        out->temp_c_x10 = (int16_t)temp;
        out->fields = SENSOR_FIELD_HUMIDITY | SENSOR_FIELD_TEMP;
        break;
    }
    default:
        return SENSOR_ERR_ARGS;
    }

    out->quality = SENSOR_OK;
    out->valid = true;
    return SENSOR_OK;
}

const char *sensor_driver_str(sensor_driver_id_t d)
{
    switch (d) {
    case SENSOR_DRIVER_MT_LIGHT:           return "mt_light";
    case SENSOR_DRIVER_TASTEK_TH:          return "tastek_th";
    case SENSOR_DRIVER_CO2_U16_CANDIDATE:  return "co2_u16_candidate";
    case SENSOR_DRIVER_MT40_SOIL_CANDIDATE:return "mt40_soil_candidate";
    default:                               return "unknown";
    }
}

const char *sensor_status_str(sensor_status_t s)
{
    switch (s) {
    case SENSOR_OK:            return "OK";
    case SENSOR_ERR_NULL:      return "ERR_NULL";
    case SENSOR_ERR_ARGS:      return "ERR_ARGS";
    case SENSOR_PARAMS_UNKNOWN:return "PARAMS_UNKNOWN";
    case SENSOR_OUT_OF_RANGE:  return "OUT_OF_RANGE";
    case SENSOR_SENTINEL:      return "SENTINEL";
    default:                   return "UNKNOWN";
    }
}
