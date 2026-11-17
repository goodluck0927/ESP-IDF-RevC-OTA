/*
 * mini_json - strict bounded JSON parser (no heap, no recursion overhead above
 * a fixed depth cap). Produces a node arena; strings are unescaped into a
 * UTF-8 buffer at parse time.
 *
 * strictness per design review: duplicate keys rejected, depth cap, escape
 * validation incl. surrogate pairs, no leading-zero numbers, no comments,
 * no trailing commas/garbage, no escaped U+0000. All size limits are
 * compile-time constants.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_MINI_JSON_H
#define FW_MINI_JSON_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define MJ_MAX_NODES 192
#define MJ_MAX_STR   2600
#define MJ_MAX_DEPTH 12

typedef enum {
    MJ_NULL = 0,
    MJ_BOOL = 1,
    MJ_NUMBER = 2,
    MJ_STRING = 3,
    MJ_ARRAY = 4,
    MJ_OBJECT = 5,
    MJ_KEY = 6, /* internal: object member name preceding its value node */
} mj_type_t;

typedef enum {
    MJ_OK = 0,
    MJ_ERR_SYNTAX,
    MJ_ERR_DEPTH,
    MJ_ERR_NODES,
    MJ_ERR_STRSPACE,
    MJ_ERR_DUPKEY,
    MJ_ERR_TRAILING,
    MJ_ERR_EMPTY,
    MJ_ERR_RANGE,
    MJ_ERR_NUL, /* escaped U+0000 inside a string: rejected so no decoded
                 * string can ever smuggle an embedded NUL past the
                 * NUL-terminated accessors */
} mj_err_t;

typedef struct {
    uint8_t type;
    bool b;
    double num;
    uint16_t s_off; /* offset into doc->str for MJ_STRING/MJ_KEY */
    uint16_t s_len;
    int16_t child;  /* first child node index (arrays/objects) */
    int16_t next;   /* next sibling node index (-1 end) */
} mj_value;

typedef struct {
    mj_value nodes[MJ_MAX_NODES];
    uint16_t node_count;
    char str[MJ_MAX_STR];
    uint16_t str_len;
    mj_err_t err;
} mj_doc;

/* Parse buf[0..len). Returns MJ_OK or an error code; doc->err mirrors it. */
mj_err_t mj_parse(mj_doc *doc, const char *buf, size_t len);

/* Root value, or NULL when the last parse failed. */
const mj_value *mj_root(const mj_doc *doc);

/* Object member by key; NULL when absent. */
const mj_value *mj_get(const mj_doc *doc, const mj_value *obj, const char *key);

/* Array length / element (NULL when out of range). */
int mj_arr_len(const mj_doc *doc, const mj_value *arr);
const mj_value *mj_arr_at(const mj_doc *doc, const mj_value *arr, int index);

/* Copy string value (already unescaped) into out. STRICT: fails (returning
 * false, out untouched) when the value does not fit in cap-1 characters —
 * there is never a silent truncation. Callers must handle the failure and
 * use the shared field limits to size their buffers. */
bool mj_str(const mj_doc *doc, const mj_value *v, char *out, size_t cap);

/* String view (not NUL-terminated). */
const char *mj_str_ptr(const mj_doc *doc, const mj_value *v);
size_t mj_str_len(const mj_doc *doc, const mj_value *v);

/* Long integer convenience: true when the number is integral and fits. */
bool mj_int(const mj_doc *doc, const mj_value *v, long long *out);

/* Serialize `in` as a quoted, escaped JSON string (including the surrounding
 * double quotes) into out. Escapes exactly what this parser rejects raw:
 * '"' and '\' with a backslash, \n \r \t, and every byte < 0x20 as \u00XX;
 * all other bytes pass through so UTF-8 payloads stay intact.
 * Returns the number of bytes written (excluding the NUL), or -1 when out
 * is too small / in is NULL; on success out is always NUL-terminated. */
int mj_escape_str(const char *in, char *out, size_t cap);

const char *mj_err_name(mj_err_t e);

#ifdef __cplusplus
}
#endif

#endif /* FW_MINI_JSON_H */
