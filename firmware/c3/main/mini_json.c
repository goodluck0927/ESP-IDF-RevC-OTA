/*
 * mini_json - strict bounded JSON parser. See header.
 *
 * Arena invariants:
 *  - Object: obj->child = first MJ_KEY node; key->next = its value node;
 *    value->next = next member's KEY node (-1 for last member).
 *  - Array: arr->child = first value; value->next = next value.
 *  - parse_value() always allocates its container node FIRST, so the index
 *    of a value about to be parsed equals doc->node_count at call time.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "mini_json.h"

#include <stdlib.h>
#include <string.h>

typedef struct {
    mj_doc *doc;
    const char *buf;
    size_t len;
    size_t pos;
} mj_parser;

static int16_t node_alloc(mj_doc *doc)
{
    if (doc->node_count >= MJ_MAX_NODES) {
        doc->err = MJ_ERR_NODES;
        return -1;
    }
    mj_value *v = &doc->nodes[doc->node_count];
    v->type = 0;
    v->b = false;
    v->num = 0.0;
    v->s_off = 0;
    v->s_len = 0;
    v->child = -1;
    v->next = -1;
    return (int16_t)doc->node_count++;
}

static bool str_reserve(mj_doc *doc, size_t need)
{
    if ((size_t)doc->str_len + need > MJ_MAX_STR) {
        doc->err = MJ_ERR_STRSPACE;
        return false;
    }
    return true;
}

static void skip_ws(mj_parser *p)
{
    while (p->pos < p->len) {
        char c = p->buf[p->pos];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
            p->pos++;
        } else {
            break;
        }
    }
}

static int hex_val(char c)
{
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    if (c >= 'A' && c <= 'F') {
        return c - 'A' + 10;
    }
    return -1;
}

static bool read_hex4(mj_parser *p, unsigned *out)
{
    if (p->pos + 4 > p->len) {
        return false;
    }
    unsigned v = 0;
    for (int i = 0; i < 4; i++) {
        int h = hex_val(p->buf[p->pos + (size_t)i]);
        if (h < 0) {
            return false;
        }
        v = (v << 4) | (unsigned)h;
    }
    p->pos += 4;
    *out = v;
    return true;
}

static bool utf8_push(mj_doc *doc, unsigned cp)
{
    char enc[4];
    size_t n;
    if (cp < 0x80u) {
        enc[0] = (char)cp;
        n = 1;
    } else if (cp < 0x800u) {
        enc[0] = (char)(0xC0u | (cp >> 6));
        enc[1] = (char)(0x80u | (cp & 0x3Fu));
        n = 2;
    } else if (cp < 0x10000u) {
        enc[0] = (char)(0xE0u | (cp >> 12));
        enc[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        enc[2] = (char)(0x80u | (cp & 0x3Fu));
        n = 3;
    } else {
        enc[0] = (char)(0xF0u | (cp >> 18));
        enc[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
        enc[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        enc[3] = (char)(0x80u | (cp & 0x3Fu));
        n = 4;
    }
    if (!str_reserve(doc, n)) {
        return false;
    }
    memcpy(&doc->str[doc->str_len], enc, n);
    doc->str_len = (uint16_t)(doc->str_len + n);
    return true;
}

static int push_byte(mj_doc *doc, char c)
{
    if (!str_reserve(doc, 1)) {
        return -1;
    }
    doc->str[doc->str_len++] = c;
    return 0;
}

/* Parse a string body starting at the opening quote.
 * On success the arena holds [start..start+len) plus a NUL terminator;
 * out_off and out_len describe the decoded content. */
static int parse_string_raw(mj_parser *p, size_t *out_off, size_t *out_len)
{
    mj_doc *doc = p->doc;
    p->pos++; /* skip '"' */
    size_t start = doc->str_len;
    while (p->pos < p->len) {
        unsigned char c = (unsigned char)p->buf[p->pos];
        if (c == '"') {
            p->pos++;
            if (push_byte(doc, '\0') != 0) {
                return -1;
            }
            *out_off = start;
            *out_len = doc->str_len - start - 1;
            return 0;
        }
        if (c == '\\') {
            p->pos++;
            if (p->pos >= p->len) {
                doc->err = MJ_ERR_SYNTAX;
                return -1;
            }
            char e = p->buf[p->pos++];
            int rc = 0;
            switch (e) {
            case '"':
                rc = push_byte(doc, '"');
                break;
            case '\\':
                rc = push_byte(doc, '\\');
                break;
            case '/':
                rc = push_byte(doc, '/');
                break;
            case 'b':
                rc = push_byte(doc, '\b');
                break;
            case 'f':
                rc = push_byte(doc, '\f');
                break;
            case 'n':
                rc = push_byte(doc, '\n');
                break;
            case 'r':
                rc = push_byte(doc, '\r');
                break;
            case 't':
                rc = push_byte(doc, '\t');
                break;
            case 'u': {
                unsigned cp;
                if (!read_hex4(p, &cp)) {
                    doc->err = MJ_ERR_SYNTAX;
                    return -1;
                }
                if (cp >= 0xD800u && cp <= 0xDBFFu) {
                    if (p->pos + 2 > p->len || p->buf[p->pos] != '\\' ||
                        p->buf[p->pos + 1] != 'u') {
                        doc->err = MJ_ERR_SYNTAX;
                        return -1;
                    }
                    p->pos += 2;
                    unsigned lo;
                    if (!read_hex4(p, &lo) || lo < 0xDC00u || lo > 0xDFFFu) {
                        doc->err = MJ_ERR_SYNTAX;
                        return -1;
                    }
                    cp = 0x10000u + ((cp - 0xD800u) << 10) + (lo - 0xDC00u);
                } else if (cp >= 0xDC00u && cp <= 0xDFFFu) {
                    doc->err = MJ_ERR_SYNTAX; /* lone low surrogate */
                    return -1;
                }
                if (cp == 0u) {
                    /* \u0000 would push a 0x00 byte into the arena: every
                     * string accessor is NUL-terminated, so an embedded NUL
                     * would silently change the value consumers see. Reject
                     * it up front (raw 0x00 bytes are already rejected by
                     * the control-character rule below). */
                    doc->err = MJ_ERR_NUL;
                    return -1;
                }
                if (!utf8_push(doc, cp)) {
                    return -1;
                }
                break;
            }
            default:
                doc->err = MJ_ERR_SYNTAX;
                return -1;
            }
            if (rc != 0) {
                return -1;
            }
        } else if (c < 0x20) {
            doc->err = MJ_ERR_SYNTAX; /* raw control character */
            return -1;
        } else {
            if (push_byte(doc, (char)c) != 0) {
                return -1;
            }
            p->pos++;
        }
    }
    doc->err = MJ_ERR_SYNTAX;
    return -1;
}

static int parse_value(mj_parser *p, int depth);

static int parse_number(mj_parser *p, mj_value *out)
{
    mj_doc *doc = p->doc;
    size_t start = p->pos;
    if (p->pos < p->len && p->buf[p->pos] == '-') {
        p->pos++;
    }
    if (p->pos >= p->len || p->buf[p->pos] < '0' || p->buf[p->pos] > '9') {
        doc->err = MJ_ERR_SYNTAX;
        return -1;
    }
    if (p->buf[p->pos] == '0') {
        p->pos++;
        if (p->pos < p->len && p->buf[p->pos] >= '0' && p->buf[p->pos] <= '9') {
            doc->err = MJ_ERR_SYNTAX; /* leading zero */
            return -1;
        }
    } else {
        while (p->pos < p->len && p->buf[p->pos] >= '0' && p->buf[p->pos] <= '9') {
            p->pos++;
        }
    }
    if (p->pos < p->len && p->buf[p->pos] == '.') {
        p->pos++;
        if (p->pos >= p->len || p->buf[p->pos] < '0' || p->buf[p->pos] > '9') {
            doc->err = MJ_ERR_SYNTAX;
            return -1;
        }
        while (p->pos < p->len && p->buf[p->pos] >= '0' && p->buf[p->pos] <= '9') {
            p->pos++;
        }
    }
    if (p->pos < p->len && (p->buf[p->pos] == 'e' || p->buf[p->pos] == 'E')) {
        p->pos++;
        if (p->pos < p->len && (p->buf[p->pos] == '+' || p->buf[p->pos] == '-')) {
            p->pos++;
        }
        if (p->pos >= p->len || p->buf[p->pos] < '0' || p->buf[p->pos] > '9') {
            doc->err = MJ_ERR_SYNTAX;
            return -1;
        }
        while (p->pos < p->len && p->buf[p->pos] >= '0' && p->buf[p->pos] <= '9') {
            p->pos++;
        }
    }
    char tmp[32];
    size_t n = p->pos - start;
    if (n >= sizeof(tmp)) {
        doc->err = MJ_ERR_RANGE;
        return -1;
    }
    memcpy(tmp, &p->buf[start], n);
    tmp[n] = '\0';
    char *end = NULL;
    out->type = MJ_NUMBER;
    out->num = strtod(tmp, &end);
    if (end == NULL || *end != '\0') {
        doc->err = MJ_ERR_RANGE;
        return -1;
    }
    return 0;
}

static int parse_value(mj_parser *p, int depth)
{
    mj_doc *doc = p->doc;
    if (depth > MJ_MAX_DEPTH) {
        doc->err = MJ_ERR_DEPTH;
        return -1;
    }
    skip_ws(p);
    if (p->pos >= p->len) {
        doc->err = MJ_ERR_SYNTAX;
        return -1;
    }
    char c = p->buf[p->pos];
    int16_t idx = node_alloc(doc);
    if (idx < 0) {
        return -1;
    }
    mj_value *v = &doc->nodes[idx];
    if (c == '{') {
        p->pos++;
        v->type = MJ_OBJECT;
        int16_t prev_val = -1;
        bool first = true;
        for (;;) {
            skip_ws(p);
            if (p->pos < p->len && p->buf[p->pos] == '}') {
                p->pos++;
                break;
            }
            if (!first) {
                if (p->pos >= p->len || p->buf[p->pos] != ',') {
                    doc->err = MJ_ERR_SYNTAX;
                    return -1;
                }
                p->pos++;
                skip_ws(p);
                if (p->pos < p->len && p->buf[p->pos] == '}') {
                    doc->err = MJ_ERR_SYNTAX; /* trailing comma */
                    return -1;
                }
            }
            first = false;
            if (p->pos >= p->len || p->buf[p->pos] != '"') {
                doc->err = MJ_ERR_SYNTAX;
                return -1;
            }
            int16_t key_idx = node_alloc(doc);
            if (key_idx < 0) {
                return -1;
            }
            mj_value *kv = &doc->nodes[key_idx];
            size_t koff = 0, klen = 0;
            if (parse_string_raw(p, &koff, &klen) != 0) {
                return -1;
            }
            kv->type = MJ_KEY;
            kv->s_off = (uint16_t)koff;
            kv->s_len = (uint16_t)klen;
            /* duplicate key check within this object */
            if (v->child >= 0) {
                const mj_value *k2 = &doc->nodes[v->child];
                for (;;) {
                    if (k2->s_len == klen &&
                        memcmp(&doc->str[k2->s_off], &doc->str[koff], klen) == 0) {
                        doc->err = MJ_ERR_DUPKEY;
                        return -1;
                    }
                    if (k2->next < 0) {
                        break;
                    }
                    const mj_value *val2 = &doc->nodes[k2->next];
                    if (val2->next < 0) {
                        break;
                    }
                    k2 = &doc->nodes[val2->next];
                }
            }
            skip_ws(p);
            if (p->pos >= p->len || p->buf[p->pos] != ':') {
                doc->err = MJ_ERR_SYNTAX;
                return -1;
            }
            p->pos++;
            int16_t val_idx = (int16_t)doc->node_count;
            if (parse_value(p, depth + 1) != 0) {
                return -1;
            }
            kv->next = val_idx;
            if (prev_val < 0) {
                v->child = key_idx;
            } else {
                doc->nodes[prev_val].next = key_idx;
            }
            prev_val = val_idx;
        }
        return 0;
    } else if (c == '[') {
        p->pos++;
        v->type = MJ_ARRAY;
        int16_t prev = -1;
        bool first = true;
        for (;;) {
            skip_ws(p);
            if (p->pos < p->len && p->buf[p->pos] == ']') {
                p->pos++;
                break;
            }
            if (!first) {
                if (p->pos >= p->len || p->buf[p->pos] != ',') {
                    doc->err = MJ_ERR_SYNTAX;
                    return -1;
                }
                p->pos++;
                skip_ws(p);
                if (p->pos < p->len && p->buf[p->pos] == ']') {
                    doc->err = MJ_ERR_SYNTAX; /* trailing comma */
                    return -1;
                }
            }
            first = false;
            int16_t ci = (int16_t)doc->node_count;
            if (parse_value(p, depth + 1) != 0) {
                return -1;
            }
            if (prev < 0) {
                v->child = ci;
            } else {
                doc->nodes[prev].next = ci;
            }
            prev = ci;
        }
        return 0;
    } else if (c == '"') {
        size_t off = 0, len = 0;
        if (parse_string_raw(p, &off, &len) != 0) {
            return -1;
        }
        v->type = MJ_STRING;
        v->s_off = (uint16_t)off;
        v->s_len = (uint16_t)len;
        return 0;
    } else if (c == 't') {
        if (p->len - p->pos < 4 || memcmp(&p->buf[p->pos], "true", 4) != 0) {
            doc->err = MJ_ERR_SYNTAX;
            return -1;
        }
        p->pos += 4;
        v->type = MJ_BOOL;
        v->b = true;
        return 0;
    } else if (c == 'f') {
        if (p->len - p->pos < 5 || memcmp(&p->buf[p->pos], "false", 5) != 0) {
            doc->err = MJ_ERR_SYNTAX;
            return -1;
        }
        p->pos += 5;
        v->type = MJ_BOOL;
        v->b = false;
        return 0;
    } else if (c == 'n') {
        if (p->len - p->pos < 4 || memcmp(&p->buf[p->pos], "null", 4) != 0) {
            doc->err = MJ_ERR_SYNTAX;
            return -1;
        }
        p->pos += 4;
        v->type = MJ_NULL;
        return 0;
    } else if (c == '-' || (c >= '0' && c <= '9')) {
        return parse_number(p, v);
    }
    doc->err = MJ_ERR_SYNTAX;
    return -1;
}

mj_err_t mj_parse(mj_doc *doc, const char *buf, size_t len)
{
    memset(doc, 0, sizeof(*doc));
    doc->err = MJ_OK;
    mj_parser p = { doc, buf, len, 0 };
    if (len == 0) {
        doc->err = MJ_ERR_EMPTY;
        return doc->err;
    }
    if (parse_value(&p, 0) != 0) {
        return doc->err != MJ_OK ? doc->err : MJ_ERR_SYNTAX;
    }
    skip_ws(&p);
    if (p.pos != p.len) {
        doc->err = MJ_ERR_TRAILING;
        return doc->err;
    }
    return MJ_OK;
}

const mj_value *mj_root(const mj_doc *doc)
{
    if (doc->node_count == 0) {
        return NULL;
    }
    return &doc->nodes[0];
}

static const mj_value *advance_member(const mj_doc *doc, const mj_value *key_node)
{
    /* key -> value -> next key */
    if (key_node->next < 0) {
        return NULL;
    }
    const mj_value *val = &doc->nodes[key_node->next];
    if (val->next < 0) {
        return NULL;
    }
    return &doc->nodes[val->next];
}

const mj_value *mj_get(const mj_doc *doc, const mj_value *obj, const char *key)
{
    if (obj == NULL || obj->type != MJ_OBJECT || obj->child < 0) {
        return NULL;
    }
    size_t klen = strlen(key);
    const mj_value *k = &doc->nodes[obj->child];
    for (;;) {
        if (k->type == MJ_KEY && k->s_len == klen &&
            memcmp(&doc->str[k->s_off], key, klen) == 0) {
            return &doc->nodes[k->next];
        }
        k = advance_member(doc, k);
        if (k == NULL) {
            return NULL;
        }
    }
}

int mj_arr_len(const mj_doc *doc, const mj_value *arr)
{
    if (arr == NULL || arr->type != MJ_ARRAY || arr->child < 0) {
        return -1;
    }
    int n = 0;
    int16_t c = arr->child;
    while (c >= 0) {
        n++;
        c = doc->nodes[c].next;
    }
    return n;
}

const mj_value *mj_arr_at(const mj_doc *doc, const mj_value *arr, int index)
{
    if (arr == NULL || arr->type != MJ_ARRAY || arr->child < 0) {
        return NULL;
    }
    int i = 0;
    const mj_value *v = &doc->nodes[arr->child];
    while (v != NULL) {
        if (i == index) {
            return v;
        }
        i++;
        if (v->next < 0) {
            break;
        }
        v = &doc->nodes[v->next];
    }
    return NULL;
}

bool mj_str(const mj_doc *doc, const mj_value *v, char *out, size_t cap)
{
    if (v == NULL || v->type != MJ_STRING || cap == 0) {
        return false;
    }
    /* STRICT: no truncation. A value longer than the caller's buffer is a
     * failure (out untouched), mirroring the shared contracts where legal
     * lengths are bounded and over-length inputs are rejected, not clipped
     * (T2-R2 #1: no silent truncation anywhere). */
    if (v->s_len > cap - 1) {
        return false;
    }
    memcpy(out, &doc->str[v->s_off], v->s_len);
    out[v->s_len] = '\0';
    return true;
}

const char *mj_str_ptr(const mj_doc *doc, const mj_value *v)
{
    if (v == NULL || v->type != MJ_STRING) {
        return NULL;
    }
    return &doc->str[v->s_off];
}

size_t mj_str_len(const mj_doc *doc, const mj_value *v)
{
    (void)doc;
    if (v == NULL || v->type != MJ_STRING) {
        return 0;
    }
    return v->s_len;
}

bool mj_int(const mj_doc *doc, const mj_value *v, long long *out)
{
    (void)doc;
    if (v == NULL || v->type != MJ_NUMBER) {
        return false;
    }
    double d = v->num;
    /* Range-check BEFORE the cast: (long long)d is undefined for values
     * outside [-2^63, 2^63). Astronomically large/negative numbers must be
     * rejected as non-integers, not wrap through UB. */
    if (!(d >= -9223372036854775808.0 && d < 9223372036854775808.0)) {
        return false;
    }
    if (d != (double)(long long)d) {
        return false;
    }
    *out = (long long)d;
    return true;
}

int mj_escape_str(const char *in, char *out, size_t cap)
{
    if (in == NULL || cap < 2) {
        return -1;
    }
    size_t pos = 0;
    out[pos++] = '"';
    for (const char *p = in; *p != '\0'; p++) {
        unsigned char c = (unsigned char)*p;
        const char *rep = NULL;
        char buf[8];
        switch (c) {
        case '"':
            rep = "\\\"";
            break;
        case '\\':
            rep = "\\\\";
            break;
        case '\n':
            rep = "\\n";
            break;
        case '\r':
            rep = "\\r";
            break;
        case '\t':
            rep = "\\t";
            break;
        default:
            if (c < 0x20) {
                buf[0] = '\\';
                buf[1] = 'u';
                buf[2] = '0';
                buf[3] = '0';
                buf[4] = (char)('0' + (c >> 4));
                buf[5] = (char)((c & 0xF) < 10 ? ('0' + (c & 0xF))
                                               : ('a' + (c & 0xF) - 10));
                buf[6] = '\0';
                rep = buf;
            }
            break;
        }
        size_t rl = rep != NULL ? strlen(rep) : 1;
        if (pos + rl + 2 > cap) { /* room for the escape + closing quote + NUL */
            return -1;
        }
        if (rep != NULL) {
            memcpy(&out[pos], rep, rl);
        } else {
            out[pos] = (char)c;
        }
        pos += rl;
    }
    out[pos++] = '"';
    out[pos] = '\0';
    return (int)pos;
}

const char *mj_err_name(mj_err_t e)
{
    switch (e) {
    case MJ_OK:
        return "ok";
    case MJ_ERR_SYNTAX:
        return "syntax";
    case MJ_ERR_DEPTH:
        return "depth";
    case MJ_ERR_NODES:
        return "node_limit";
    case MJ_ERR_STRSPACE:
        return "string_limit";
    case MJ_ERR_DUPKEY:
        return "duplicate_key";
    case MJ_ERR_TRAILING:
        return "trailing_data";
    case MJ_ERR_EMPTY:
        return "empty";
    case MJ_ERR_RANGE:
        return "number_range";
    case MJ_ERR_NUL:
        return "nul_in_string";
    default:
        return "unknown";
    }
}
