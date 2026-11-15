/*
 * manifest - OTA application manifest parser/validator. See header.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#include "manifest.h"

#include <ctype.h>
#include <string.h>

#include "semver.h"

static bool copy_str(const mj_doc *doc, const mj_value *v, char *out, size_t cap,
                     bool required, bool *present)
{
    if (present) {
        *present = false;
    }
    if (v == NULL) {
        return !required;
    }
    if (v->type != MJ_STRING) {
        return false;
    }
    if (present) {
        *present = true;
    }
    return mj_str(doc, v, out, cap);
}

static bool is_ascii_url_path(const char *s, size_t cap)
{
    size_t n = strlen(s);
    if (n == 0 || n >= cap) {
        return false;
    }
    if (s[0] != '/') {
        return false; /* must be same-origin absolute path */
    }
    if (strstr(s, "..") != NULL) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                  (c >= '0' && c <= '9') ||
                  c == '/' || c == '.' || c == '_' || c == '-' || c == '~';
        if (!ok) {
            return false;
        }
    }
    return true;
}

static bool is_hex64(const char *s)
{
    if (strlen(s) != MANIFEST_SHA256_HEX_LEN) {
        return false;
    }
    for (int i = 0; i < MANIFEST_SHA256_HEX_LEN; i++) {
        if (!isxdigit((unsigned char)s[i])) {
            return false;
        }
    }
    return true;
}

manifest_err_t manifest_parse(const char *buf, size_t len, mj_doc *doc,
                              ota_manifest_t *out)
{
    memset(out, 0, sizeof(*out));
    mj_err_t je = mj_parse(doc, buf, len);
    if (je != MJ_OK) {
        return MANIFEST_ERR_JSON;
    }
    const mj_value *root = mj_root(doc);
    const mj_value *v;

    v = mj_get(doc, root, "schema_version");
    long long sv;
    if (v == NULL || !mj_int(doc, v, &sv)) {
        return MANIFEST_ERR_SCHEMA_VERSION;
    }
    out->schema_version = (int)sv;
    if (out->schema_version != 1) {
        return MANIFEST_ERR_SCHEMA_VERSION;
    }

    v = mj_get(doc, root, "release_id");
    if (!copy_str(doc, v, out->release_id, sizeof(out->release_id), true, NULL) ||
        out->release_id[0] == '\0') {
        return MANIFEST_ERR_FIELD;
    }

    v = mj_get(doc, root, "artifact_type");
    if (!copy_str(doc, v, out->artifact_type, sizeof(out->artifact_type), true, NULL)) {
        return MANIFEST_ERR_FIELD;
    }
    if (strcmp(out->artifact_type, "application") == 0) {
        /* ok */
    } else if (strcmp(out->artifact_type, "profile_bundle") == 0) {
        return MANIFEST_ERR_PROFILE_BUNDLE; /* explicit M0 rejection */
    } else {
        return MANIFEST_ERR_ARTIFACT_TYPE;
    }

    v = mj_get(doc, root, "version");
    if (!copy_str(doc, v, out->version, sizeof(out->version), true, NULL)) {
        return MANIFEST_ERR_FIELD;
    }
    fw_semver_t sem;
    if (!fw_semver_parse(out->version, &sem)) {
        return MANIFEST_ERR_VERSION;
    }

    v = mj_get(doc, root, "chip");
    if (!copy_str(doc, v, out->chip, sizeof(out->chip), true, NULL) ||
        out->chip[0] == '\0') {
        return MANIFEST_ERR_FIELD;
    }
    v = mj_get(doc, root, "board_id");
    if (!copy_str(doc, v, out->board_id, sizeof(out->board_id), true, NULL) ||
        out->board_id[0] == '\0') {
        return MANIFEST_ERR_FIELD;
    }
    v = mj_get(doc, root, "partition_layout");
    if (!copy_str(doc, v, out->partition_layout, sizeof(out->partition_layout), true,
                  NULL) ||
        out->partition_layout[0] == '\0') {
        return MANIFEST_ERR_FIELD;
    }

    out->config_schema_min = -1;
    out->config_schema_max = -1;
    v = mj_get(doc, root, "config_schema_min");
    if (v == NULL || !mj_int(doc, v, &out->config_schema_min)) {
        return MANIFEST_ERR_FIELD;
    }
    v = mj_get(doc, root, "config_schema_max");
    if (v == NULL || !mj_int(doc, v, &out->config_schema_max)) {
        return MANIFEST_ERR_FIELD;
    }
    if (out->config_schema_min < 0 || out->config_schema_max < out->config_schema_min ||
        out->config_schema_max > 1000) {
        return MANIFEST_ERR_RANGE;
    }

    v = mj_get(doc, root, "min_bootstrap_version");
    if (v != NULL) {
        if (v->type == MJ_NULL) {
            out->has_min_bootstrap = false;
        } else {
            if (!copy_str(doc, v, out->min_bootstrap_version,
                          sizeof(out->min_bootstrap_version), false, NULL)) {
                return MANIFEST_ERR_FIELD;
            }
            out->has_min_bootstrap = out->min_bootstrap_version[0] != '\0';
        }
    }

    v = mj_get(doc, root, "files");
    if (v == NULL || v->type != MJ_ARRAY) {
        return MANIFEST_ERR_FILE;
    }
    int n = mj_arr_len(doc, v);
    if (n < 1 || n > MANIFEST_MAX_FILES) {
        return MANIFEST_ERR_FILE;
    }
    out->file_count = n;
    for (int i = 0; i < n; i++) {
        const mj_value *fv = mj_arr_at(doc, v, i);
        if (fv == NULL || fv->type != MJ_OBJECT) {
            return MANIFEST_ERR_FILE;
        }
        manifest_file_t *f = &out->files[i];
        const mj_value *pv = mj_get(doc, fv, "path");
        if (!copy_str(doc, pv, f->path, sizeof(f->path), true, NULL) ||
            f->path[0] == '\0') {
            return MANIFEST_ERR_FILE;
        }
        const mj_value *uv = mj_get(doc, fv, "url");
        if (!copy_str(doc, uv, f->url, sizeof(f->url), true, NULL)) {
            return MANIFEST_ERR_FILE;
        }
        const mj_value *zv = mj_get(doc, fv, "size");
        long long size;
        if (zv == NULL || !mj_int(doc, zv, &size) || size <= 0 ||
            size > 0x1F0000LL) {
            return MANIFEST_ERR_SIZE;
        }
        f->size = (uint32_t)size;
        const mj_value *hv = mj_get(doc, fv, "sha256");
        if (!copy_str(doc, hv, f->sha256, sizeof(f->sha256), true, NULL) ||
            !is_hex64(f->sha256)) {
            return MANIFEST_ERR_SHA;
        }
    }
    return MANIFEST_OK;
}

manifest_err_t manifest_validate(const ota_manifest_t *m,
                                 const manifest_device_info_t *dev)
{
    if (m->schema_version != 1 || strcmp(m->artifact_type, "application") != 0) {
        return MANIFEST_ERR_ARTIFACT_TYPE;
    }
    if (strcmp(m->chip, dev->chip) != 0) {
        return MANIFEST_ERR_CHIP;
    }
    if (strcmp(m->board_id, dev->board_id) != 0) {
        return MANIFEST_ERR_BOARD;
    }
    /* Device layout is derived from the ACTUAL running partition table at
     * boot (coordinator requirement #3). Unknown layout rejects everything. */
    if (dev->partition_layout == NULL || dev->partition_layout[0] == '\0' ||
        strcmp(dev->partition_layout, "unknown") == 0) {
        return MANIFEST_ERR_LAYOUT;
    }
    if (strcmp(m->partition_layout, dev->partition_layout) != 0) {
        return MANIFEST_ERR_LAYOUT;
    }
    if (dev->config_schema < m->config_schema_min ||
        dev->config_schema > m->config_schema_max) {
        return MANIFEST_ERR_CONFIG_SCHEMA;
    }
    if (m->has_min_bootstrap && dev->bootstrap_version != NULL &&
        dev->bootstrap_version[0] != '\0') {
        if (fw_semver_compare(dev->bootstrap_version, m->min_bootstrap_version) < 0) {
            return MANIFEST_ERR_BOOTSTRAP;
        }
    }
    if (m->file_count != 1) {
        return MANIFEST_ERR_FILE; /* M0 application updates carry exactly app.bin */
    }
    const manifest_file_t *f = &m->files[0];
    if (strcmp(f->path, "app.bin") != 0) {
        return MANIFEST_ERR_FILE;
    }
    if (!is_ascii_url_path(f->url, sizeof(f->url))) {
        return MANIFEST_ERR_URL;
    }
    if (f->size == 0 || f->size > dev->slot_size) {
        return MANIFEST_ERR_SIZE;
    }
    return MANIFEST_OK;
}

bool manifest_is_newer(const ota_manifest_t *m, const char *running_version)
{
    if (running_version == NULL || running_version[0] == '\0') {
        return true;
    }
    return fw_semver_compare(m->version, running_version) > 0;
}

bool manifest_sha_equal(const char *hex_a, const char *hex_b)
{
    if (!is_hex64(hex_a) || !is_hex64(hex_b)) {
        return false;
    }
    for (int i = 0; i < MANIFEST_SHA256_HEX_LEN; i++) {
        int a = tolower((unsigned char)hex_a[i]);
        int b = tolower((unsigned char)hex_b[i]);
        if (a != b) {
            return false;
        }
    }
    return true;
}

const char *manifest_err_name(manifest_err_t e)
{
    switch (e) {
    case MANIFEST_OK:
        return "ok";
    case MANIFEST_ERR_JSON:
        return "manifest_json";
    case MANIFEST_ERR_SCHEMA_VERSION:
        return "schema_version";
    case MANIFEST_ERR_ARTIFACT_TYPE:
        return "artifact_type";
    case MANIFEST_ERR_PROFILE_BUNDLE:
        return "profile_bundle_unsupported";
    case MANIFEST_ERR_FIELD:
        return "manifest_field";
    case MANIFEST_ERR_RANGE:
        return "manifest_range";
    case MANIFEST_ERR_VERSION:
        return "manifest_version";
    case MANIFEST_ERR_CHIP:
        return "chip_mismatch";
    case MANIFEST_ERR_BOARD:
        return "board_mismatch";
    case MANIFEST_ERR_LAYOUT:
        return "partition_layout_mismatch";
    case MANIFEST_ERR_CONFIG_SCHEMA:
        return "config_schema_gap";
    case MANIFEST_ERR_BOOTSTRAP:
        return "bootstrap_too_old";
    case MANIFEST_ERR_FILE:
        return "manifest_file";
    case MANIFEST_ERR_SHA:
        return "sha256_format";
    case MANIFEST_ERR_URL:
        return "url_unsafe";
    case MANIFEST_ERR_SIZE:
        return "size_exceeds_slot";
    case MANIFEST_ERR_NOT_NEWER:
        return "not_newer";
    default:
        return "unknown";
    }
}
