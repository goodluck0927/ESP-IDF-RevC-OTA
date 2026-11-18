/*
 * modbus_rtu - portable read-only Modbus RTU codec; see modbus_rtu.h for
 * the full contract (wire format, late-frame rules, validation order).
 * Deliberately free of ESP-IDF, allocation, serial I/O and global state.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "modbus_rtu.h"

/* CRC16/MODBUS: init 0xFFFF, poly 0xA001, per design §5.1 (逐字节异或、
 * 每字节右移8次、最低位为1时异或多项式). Matches CRC-16/MODBUS ("123456789"
 * -> 0x4B37) and the design §5.3 vectors. */
uint16_t modbus_crc16(const uint8_t *data, size_t len)
{
    uint16_t crc = 0xFFFFu;
    size_t i;

    if (data == NULL) {
        return 0;
    }
    for (i = 0; i < len; i++) {
        uint8_t bit;
        crc ^= data[i];
        for (bit = 0; bit < 8; bit++) {
            if (crc & 1u) {
                crc = (uint16_t)((crc >> 1) ^ 0xA001u);
            } else {
                crc = (uint16_t)(crc >> 1);
            }
        }
    }
    return crc;
}

/* Append a CRC low-byte-first, the wire order for every RTU frame. */
static void crc16_append(uint8_t *out, size_t at, uint16_t crc)
{
    out[at] = (uint8_t)(crc & 0xFFu);        /* low byte first (§5.1) */
    out[at + 1] = (uint8_t)((crc >> 8) & 0xFFu);
}

uint32_t modbus_t35_us(uint32_t baud)
{
    /* 3.5 chars * 10 bits / baud seconds = 35000000/baud microseconds.
     * Above 19200 baud the fixed 1.75 ms gap applies (§5.1). */
    if (baud == 0u || baud > 1000000u) {
        return 0;
    }
    if (baud > MODBUS_T35_BAUD_THRESH) {
        return MODBUS_T35_US_ABOVE;
    }
    return (35000000u + baud - 1u) / baud; /* round up: "at least" 3.5 chars */
}

/* Common builder checks, then the fixed 8-byte request shape:
 * addr fc regHi regLo cntHi cntLo crcLo crcHi. */
static modbus_status_t build_req8(uint8_t *out, size_t cap, uint8_t addr,
                                  uint8_t fc, uint16_t reg, uint16_t count,
                                  size_t *out_len)
{
    if (out == NULL || out_len == NULL) {
        return MODBUS_ERR_NULL;
    }
    if (addr < MODBUS_ADDR_MIN || addr > MODBUS_ADDR_MAX || cap < 8u) {
        return MODBUS_ERR_ARGS;
    }
    out[0] = addr;
    out[1] = fc;
    out[2] = (uint8_t)(reg >> 8);
    out[3] = (uint8_t)(reg & 0xFFu);
    out[4] = (uint8_t)(count >> 8);
    out[5] = (uint8_t)(count & 0xFFu);
    crc16_append(out, 6, modbus_crc16(out, 6));
    *out_len = 8u;
    return MODBUS_OK;
}

modbus_status_t modbus_build_fc03_req(uint8_t *out, size_t cap, uint8_t addr,
                                      uint16_t start_reg, uint16_t count,
                                      size_t *out_len)
{
    if (count < 1u || count > MODBUS_FC03_MAX_REGS) {
        return MODBUS_ERR_ARGS;
    }
    return build_req8(out, cap, addr, MODBUS_FUNC_READ_HOLDING, start_reg,
                      count, out_len);
}

modbus_status_t modbus_build_mt42_req(uint8_t *out, size_t cap, uint8_t addr,
                                      uint16_t param_reg, size_t *out_len)
{
    if (param_reg != MODBUS_MT_REG_CORRECTION &&
        param_reg != MODBUS_MT_REG_RANGE) {
        return MODBUS_ERR_ARGS; /* FC42 reads only 0x0044/0x0045 (§5.2) */
    }
    return build_req8(out, cap, addr, MODBUS_FUNC_MT_PARAM, param_reg,
                      1u, out_len);
}

/* Fixed validation order (see header): null -> short -> CRC -> address ->
 * function -> length, so corrupt frames are never decoded further. */
static modbus_status_t parse_checks(const uint8_t *frame, size_t frame_len,
                                    uint8_t expect_addr,
                                    uint8_t *out_function)
{
    uint16_t crc_run, crc_wire;

    if (frame_len < MODBUS_EXC_RSP_LEN) {
        return MODBUS_ERR_SHORT; /* smallest valid reply is 5 bytes */
    }
    crc_run = modbus_crc16(frame, frame_len - 2u);
    crc_wire = (uint16_t)((uint16_t)frame[frame_len - 2u] |
                          (uint16_t)((uint16_t)frame[frame_len - 1u] << 8));
    if (crc_run != crc_wire) {
        return MODBUS_ERR_CRC;
    }
    if (frame[0] != expect_addr) {
        return MODBUS_ERR_ADDRESS;
    }
    *out_function = frame[1];
    return MODBUS_OK;
}

modbus_status_t modbus_parse_fc03_rsp(const uint8_t *frame, size_t frame_len,
                                      uint8_t expect_addr,
                                      uint16_t expect_count,
                                      uint16_t *regs, size_t regs_cap,
                                      uint8_t *out_exception_code)
{
    uint8_t fc;
    uint16_t byte_count;
    uint16_t i;

    if (frame == NULL || regs == NULL || out_exception_code == NULL) {
        return MODBUS_ERR_NULL;
    }
    if (expect_count < 1u || expect_count > MODBUS_FC03_MAX_REGS ||
        regs_cap < (size_t)expect_count) {
        return MODBUS_ERR_ARGS; /* caller contract, not a wire problem */
    }

    fc = 0;
    {
        modbus_status_t st = parse_checks(frame, frame_len, expect_addr, &fc);
        if (st != MODBUS_OK) {
            return st;
        }
    }

    if (fc == MODBUS_EXC_READ_HOLDING) {
        /* Valid exception: reported distinctly from MODBUS_OK data. */
        if (frame_len != MODBUS_EXC_RSP_LEN) {
            return MODBUS_ERR_LENGTH;
        }
        *out_exception_code = frame[2];
        return MODBUS_EXCEPTION;
    }
    if (fc != MODBUS_FUNC_READ_HOLDING) {
        /* Covers 0x04..0x06, exceptions of other functions (0x84...). */
        return MODBUS_ERR_FUNCTION;
    }

    byte_count = frame[2];
    if (byte_count != (uint16_t)(expect_count * 2u)) {
        return MODBUS_ERR_LENGTH; /* exact byte count (§5.1) */
    }
    if (frame_len != (size_t)byte_count + (size_t)MODBUS_FC03_RSP_BASE_LEN) {
        return MODBUS_ERR_LENGTH; /* exact complete length, no trailing bytes */
    }

    for (i = 0; i < expect_count; i++) {
        size_t o = 3u + (size_t)i * 2u;
        regs[i] = (uint16_t)(((uint16_t)frame[o] << 8) | frame[o + 1u]);
    }
    return MODBUS_OK;
}

modbus_status_t modbus_parse_mt42_rsp(const uint8_t *frame, size_t frame_len,
                                      uint8_t expect_addr, uint16_t expect_reg,
                                      uint16_t *out_value,
                                      uint8_t *out_exception_code)
{
    uint8_t fc;

    if (frame == NULL || out_value == NULL || out_exception_code == NULL) {
        return MODBUS_ERR_NULL;
    }
    if (expect_reg != MODBUS_MT_REG_CORRECTION &&
        expect_reg != MODBUS_MT_REG_RANGE) {
        return MODBUS_ERR_ARGS;
    }

    fc = 0;
    {
        modbus_status_t st = parse_checks(frame, frame_len, expect_addr, &fc);
        if (st != MODBUS_OK) {
            return st;
        }
    }

    if (fc == MODBUS_FUNC_MT_PARAM) {
        if (frame_len != MODBUS_FC42_RSP_LEN) {
            return MODBUS_ERR_LENGTH;
        }
        if (((uint16_t)(((uint16_t)frame[2] << 8) | frame[3])) != expect_reg) {
            return MODBUS_ERR_ECHO; /* echoed register mismatch */
        }
        *out_value = (uint16_t)(((uint16_t)frame[4] << 8) | frame[5]);
        return MODBUS_OK;
    }
    if (fc == MODBUS_EXC_MT_PARAM) {
        /* Standard 0x80-offset exception for the vendor FC; kept distinct
         * from parameter data. */
        if (frame_len != MODBUS_EXC_RSP_LEN) {
            return MODBUS_ERR_LENGTH;
        }
        *out_exception_code = frame[2];
        return MODBUS_EXCEPTION;
    }
    return MODBUS_ERR_FUNCTION;
}

const char *modbus_status_str(modbus_status_t st)
{
    switch (st) {
    case MODBUS_OK:            return "OK";
    case MODBUS_ERR_NULL:      return "ERR_NULL";
    case MODBUS_ERR_ARGS:      return "ERR_ARGS";
    case MODBUS_ERR_SHORT:     return "ERR_SHORT";
    case MODBUS_ERR_CRC:       return "ERR_CRC";
    case MODBUS_ERR_ADDRESS:   return "ERR_ADDRESS";
    case MODBUS_ERR_FUNCTION:  return "ERR_FUNCTION";
    case MODBUS_ERR_LENGTH:    return "ERR_LENGTH";
    case MODBUS_ERR_ECHO:      return "ERR_ECHO";
    case MODBUS_EXCEPTION:     return "EXCEPTION";
    default:                   return "UNKNOWN";
    }
}
