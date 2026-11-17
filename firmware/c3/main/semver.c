/*
 * semver - strict SemVer 2.0.0 parse/compare.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "semver.h"

#include <ctype.h>
#include <stdlib.h>
#include <string.h>

static bool parse_uint(const char *s, size_t len, unsigned long *out)
{
    if (len == 0 || len > 10) {
        return false;
    }
    if (s[0] == '0' && len > 1) {
        return false; /* no leading zeros */
    }
    unsigned long v = 0;
    for (size_t i = 0; i < len; i++) {
        if (!isdigit((unsigned char)s[i])) {
            return false;
        }
        unsigned long d = (unsigned long)(s[i] - '0');
        /* cap BEFORE accumulating: unsigned long is 32-bit on riscv32 and on
         * LLP64/ILP32 hosts, so v*10+d would wrap mod 2^32 (e.g. 4294967297
         * -> 1). Shared cap: MAX_NUMERIC_COMPONENT = 2147483647. */
        if (v > (SEMVER_MAX_COMPONENT - d) / 10u) {
            return false;
        }
        v = v * 10u + d;
    }
    *out = v;
    return true;
}

static bool valid_pre_ident(const char *s, size_t len)
{
    if (len == 0) {
        return false;
    }
    bool numeric = true;
    for (size_t i = 0; i < len; i++) {
        char c = s[i];
        if (!(isdigit((unsigned char)c) || isalpha((unsigned char)c) || c == '-')) {
            return false;
        }
        if (!isdigit((unsigned char)c)) {
            numeric = false;
        }
    }
    if (numeric && s[0] == '0' && len > 1) {
        return false; /* numeric identifiers must not have leading zeros */
    }
    return true;
}

/* Build metadata: dot-separated non-empty identifiers of [0-9A-Za-z-]
 * (shared SEMVER_PATTERN: every build segment is [0-9A-Za-z-]+; empty
 * segments like "a..b" or a trailing '.' are rejected). */
static bool valid_build(const char *s, size_t len)
{
    if (len == 0) {
        return false;
    }
    size_t seg_start = 0;
    for (size_t i = 0; i <= len; i++) {
        if (i == len || s[i] == '.') {
            if (i == seg_start) {
                return false; /* empty build segment */
            }
            seg_start = i + 1;
            continue;
        }
        char c = s[i];
        if (!(isdigit((unsigned char)c) || isalpha((unsigned char)c) || c == '-')) {
            return false;
        }
    }
    return true;
}

bool fw_semver_parse(const char *s, fw_semver_t *out)
{
    fw_semver_t zero = { 0, 0, 0, NULL, 0, false };
    if (out) {
        *out = zero;
    }
    if (s == NULL || s[0] == '\0') {
        return false;
    }
    if (strlen(s) > SEMVER_MAX_TOTAL_LEN) {
        return false; /* shared MAX_TOTAL_LENGTH = 255 */
    }
    const char *p = s;
    const char *dot1 = strchr(p, '.');
    if (dot1 == NULL) {
        return false;
    }
    const char *dot2 = strchr(dot1 + 1, '.');
    if (dot2 == NULL) {
        return false;
    }
    unsigned long mj, mn, pt;
    if (!parse_uint(p, (size_t)(dot1 - p), &mj)) {
        return false;
    }
    if (!parse_uint(dot1 + 1, (size_t)(dot2 - dot1 - 1), &mn)) {
        return false;
    }
    /* patch runs until '-', '+' or end */
    const char *q = dot2 + 1;
    while (*q != '\0' && *q != '-' && *q != '+') {
        q++;
    }
    if (!parse_uint(dot2 + 1, (size_t)(q - dot2 - 1), &pt)) {
        return false;
    }
    const char *pre = NULL;
    size_t pre_len = 0;
    if (*q == '-') {
        const char *plus = strchr(q, '+');
        const char *pre_end = plus ? plus : q + strlen(q);
        pre = q + 1;
        pre_len = (size_t)(pre_end - pre);
        /* validate each dot-separated identifier */
        const char *seg = pre;
        size_t seg_total = 0;
        for (size_t i = 0; i <= pre_len; i++) {
            if (i == pre_len || pre[i] == '.') {
                if (!valid_pre_ident(seg, i - seg_total)) {
                    return false;
                }
                seg = pre + i + 1;
                seg_total = i + 1;
            }
        }
        q = pre_end;
    }
    if (*q == '+') {
        if (!valid_build(q + 1, strlen(q + 1))) {
            return false;
        }
        q += strlen(q);
    }
    if (*q != '\0') {
        return false;
    }
    if (out) {
        out->major = mj;
        out->minor = mn;
        out->patch = pt;
        out->pre = pre;
        out->pre_len = pre_len;
        out->valid = true;
    }
    return true;
}

static int cmp_pre_ident(const char *a, size_t alen, const char *b, size_t blen)
{
    /* numeric identifiers: lower value precedes */
    bool a_num = true, b_num = true;
    for (size_t i = 0; i < alen; i++) {
        if (!isdigit((unsigned char)a[i])) {
            a_num = false;
        }
    }
    for (size_t i = 0; i < blen; i++) {
        if (!isdigit((unsigned char)b[i])) {
            b_num = false;
        }
    }
    if (a_num && b_num) {
        /* compare without leading zeros; parse_uint already rejected them */
        if (alen != blen) {
            return alen < blen ? -1 : 1;
        }
        int c = memcmp(a, b, alen);
        return c < 0 ? -1 : (c > 0 ? 1 : 0);
    }
    if (a_num && !b_num) {
        return -1; /* numeric < alphanumeric */
    }
    if (!a_num && b_num) {
        return 1;
    }
    size_t n = alen < blen ? alen : blen;
    int c = memcmp(a, b, n);
    if (c != 0) {
        return c < 0 ? -1 : 1;
    }
    if (alen != blen) {
        return alen < blen ? -1 : 1;
    }
    return 0;
}

int fw_semver_compare_parsed(const fw_semver_t *a, const fw_semver_t *b)
{
    if (a->major != b->major) {
        return a->major < b->major ? -1 : 1;
    }
    if (a->minor != b->minor) {
        return a->minor < b->minor ? -1 : 1;
    }
    if (a->patch != b->patch) {
        return a->patch < b->patch ? -1 : 1;
    }
    if (a->pre_len == 0 && b->pre_len == 0) {
        return 0;
    }
    if (a->pre_len == 0) {
        return 1; /* release > prerelease */
    }
    if (b->pre_len == 0) {
        return -1;
    }
    /* walk dot-separated identifiers */
    size_t ai = 0, bi = 0;
    while (ai < a->pre_len && bi < b->pre_len) {
        size_t aj = ai, bj = bi;
        while (aj < a->pre_len && a->pre[aj] != '.') {
            aj++;
        }
        while (bj < b->pre_len && b->pre[bj] != '.') {
            bj++;
        }
        int c = cmp_pre_ident(a->pre + ai, aj - ai, b->pre + bi, bj - bi);
        if (c != 0) {
            return c;
        }
        ai = aj + 1;
        bi = bj + 1;
    }
    if (ai >= a->pre_len && bi >= b->pre_len) {
        return 0;
    }
    return ai >= a->pre_len ? -1 : 1; /* fewer identifiers = lower */
}

int fw_semver_compare(const char *a, const char *b)
{
    fw_semver_t va, vb;
    if (!fw_semver_parse(a, &va) || !fw_semver_parse(b, &vb)) {
        return -2;
    }
    return fw_semver_compare_parsed(&va, &vb);
}
