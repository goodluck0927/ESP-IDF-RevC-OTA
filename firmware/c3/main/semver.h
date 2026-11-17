/*
 * semver - strict SemVer 2.0.0 parse/compare ("MAJOR.MINOR.PATCH[-prerelease]").
 * Used for manifest version gates (design §16.2) and running-version compare.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_SEMVER_H
#define FW_SEMVER_H

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    unsigned long major;
    unsigned long minor;
    unsigned long patch;
    const char *pre;   /* pointer into original string, NULL if none */
    size_t pre_len;
    bool valid;
} fw_semver_t;

/* Maximum accepted version length (shared MAX_TOTAL_LENGTH, semver.ts). */
#define SEMVER_MAX_TOTAL_LEN 255
/* Numeric core components are capped below 2^31 (shared
 * MAX_NUMERIC_COMPONENT = 2147483647, semver.ts) BEFORE conversion so no
 * 32-bit unsigned long wrap can occur on any target. */
#define SEMVER_MAX_COMPONENT 2147483647UL

/* Parse "1.2.3" or "1.2.3-rc.1[+build]". Build metadata ignored for compare. */
bool fw_semver_parse(const char *s, fw_semver_t *out);

/* -1 a<b, 0 equal, 1 a>b; returns -2 if either string invalid. */
int fw_semver_compare(const char *a, const char *b);

int fw_semver_compare_parsed(const fw_semver_t *a, const fw_semver_t *b);

#ifdef __cplusplus
}
#endif

#endif /* FW_SEMVER_H */
