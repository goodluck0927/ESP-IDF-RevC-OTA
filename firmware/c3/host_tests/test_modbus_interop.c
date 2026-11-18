/* C requests match inputs to the JS simulator; C then consumes its replies. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "modbus_rtu.h"
#include "sensor_profile.h"
#include "modbus_interop_frames.h"

static unsigned checks;

static void check(bool condition, const char *expr, int line)
{
    ++checks;
    if (!condition) {
        fprintf(stderr, "line %d: %s\n", line, expr);
        exit(EXIT_FAILURE);
    }
}

#define CHECK(expr) check((expr), #expr, __LINE__)
#define FRAME(name) name##_req, sizeof(name##_req), name##_rsp, sizeof(name##_rsp)

static void feed_param(sensor_profile_t *p, uint16_t reg, uint16_t expected,
                       const uint8_t *req, size_t req_len,
                       const uint8_t *rsp, size_t rsp_len)
{
    uint8_t built[MODBUS_FC42_REQ_LEN];
    size_t built_len = 0;
    uint8_t code = 0;
    uint16_t value = 0;
    CHECK(modbus_build_mt42_req(built, sizeof(built), p->addr, reg, &built_len) == MODBUS_OK);
    CHECK(built_len == req_len && memcmp(built, req, req_len) == 0);
    CHECK(modbus_parse_mt42_rsp(rsp, rsp_len, p->addr, reg, &value, &code) == MODBUS_OK);
    CHECK(value == expected);
    CHECK(sensor_profile_light_param(p, reg, value) == SENSOR_OK);
}

static sensor_sample_t decode(const sensor_profile_t *p,
                              const uint8_t *req, size_t req_len,
                              const uint8_t *rsp, size_t rsp_len,
                              sensor_status_t expected)
{
    uint8_t built[MODBUS_FC03_REQ_LEN];
    size_t built_len = 0;
    uint8_t code = 0;
    uint16_t words[2];
    sensor_sample_t sample;
    CHECK(modbus_build_fc03_req(built, sizeof(built), p->addr, p->start_reg,
                               p->reg_count, &built_len) == MODBUS_OK);
    CHECK(built_len == req_len && memcmp(built, req, req_len) == 0);
    CHECK(modbus_parse_fc03_rsp(rsp, rsp_len, p->addr, p->reg_count, words, 2, &code) == MODBUS_OK);
    CHECK(sensor_profile_decode(p, words, p->reg_count, &sample) == expected);
    CHECK(sample.quality == expected && sample.valid == (expected == SENSOR_OK));
    return sample;
}

static void reject_light(const uint8_t *rsp, size_t len,
                         modbus_status_t expected, uint8_t expected_code)
{
    uint16_t word = 0xBEEFu;
    uint8_t code = 0;
    CHECK(modbus_parse_fc03_rsp(rsp, len, 1, 1, &word, 1, &code) == expected);
    CHECK(word == 0xBEEFu && code == expected_code);
}

int main(void)
{
    sensor_profile_t l1, l2, c, a, s;
    sensor_sample_t sample;
    CHECK(sensor_profile_init_light(&l1, 2, 1) == 0);
    CHECK(sensor_profile_init_light(&l2, 2, 3) == 0);
    CHECK(sensor_profile_init_co2(&c, 3, 1, 10000) == 0);
    CHECK(sensor_profile_init_tastek(&a, 3, 2) == 0);
    CHECK(sensor_profile_init_soil(&s, 3, 4) == 0);
    CHECK(l1.addr == c.addr && l1.channel != c.channel);

    feed_param(&l1, MODBUS_MT_REG_RANGE, 0x31, FRAME(light1_range));
    feed_param(&l2, MODBUS_MT_REG_RANGE, 0x30, FRAME(light2_range));
    feed_param(&l1, MODBUS_MT_REG_CORRECTION, 1200, FRAME(light1_correction));
    feed_param(&l2, MODBUS_MT_REG_CORRECTION, 650, FRAME(light2_correction));

    sample = decode(&l1, FRAME(light1), SENSOR_OK);
    CHECK(sample.fields == SENSOR_FIELD_LIGHT && sample.lux == 3000 && !sample.candidate);
    sample = decode(&c, FRAME(co2), SENSOR_OK);
    CHECK(sample.fields == SENSOR_FIELD_CO2 && sample.co2_ppm == 775 && sample.candidate);
    sample = decode(&l2, FRAME(light2), SENSOR_OK);
    CHECK(sample.fields == SENSOR_FIELD_LIGHT && sample.lux == 3600 && !sample.candidate);
    sample = decode(&a, FRAME(air), SENSOR_OK);
    CHECK(sample.fields == (SENSOR_FIELD_HUMIDITY | SENSOR_FIELD_TEMP));
    CHECK(sample.rh_x10 == 610 && sample.temp_c_x10 == 257 && !sample.candidate);
    sample = decode(&s, FRAME(soil), SENSOR_OK);
    CHECK(sample.fields == (SENSOR_FIELD_HUMIDITY | SENSOR_FIELD_TEMP));
    CHECK(sample.rh_x10 == 450 && sample.temp_c_x10 == -123 && sample.candidate);

    reject_light(bad_crc_rsp, sizeof(bad_crc_rsp), MODBUS_ERR_CRC, 0);
    reject_light(short_frame_rsp, sizeof(short_frame_rsp), MODBUS_ERR_SHORT, 0);
    reject_light(exception_rsp, sizeof(exception_rsp), MODBUS_EXCEPTION, 4);
    sample = decode(&a, air_req, sizeof(air_req), bad_rh_rsp, sizeof(bad_rh_rsp), SENSOR_OUT_OF_RANGE);
    CHECK(sample.fields == 0);
    printf("Modbus JS/C interop (synthetic): %u checks, 0 failed\n", checks);
    return EXIT_SUCCESS;
}
