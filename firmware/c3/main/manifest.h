/*
 * manifest - OTA application manifest parser/validator (design §16.2).
 * Portable core (no ESP APIs) so it is host-testable.
 *
 * Copyright (c) 2025 ESP-IDF-RevC-OTA project authors.
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef FW_MANIFEST_H
#define FW_MANIFEST_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "mini_json.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Field limits mirror packages/contracts/src (single semantic source):
 *   release_id 1..127 chars (RELEASE_ID_PATTERN, shared.ts)
 *   version / min_bootstrap_version <= 255 chars (MAX_TOTAL_LENGTH, semver.ts)
 *   board_id <= 48 chars (LOWERCASE_ID_PATTERN, shared.ts)
 * Buffers are limit + NUL. */
#define MANIFEST_MAX_FILES       1    /* shared: files contains exactly one entry */
#define MANIFEST_PATH_MAX        48
#define MANIFEST_URL_MAX         160  /* canonical URL worst case: 21+127+8 + NUL */
#define MANIFEST_SHA256_HEX_LEN  64
#define MANIFEST_VERSION_MAX     256  /* 255 + NUL */
#define MANIFEST_RELEASE_MAX     128  /* 127 + NUL */
#define MANIFEST_ID_MAX          49   /* 48 + NUL (board_id / chip / partition_layout) */

/* Error codes (stable strings exposed via manifest_err_name). */
typedef enum {
    MANIFEST_OK = 0,
    MANIFEST_ERR_JSON,            /* not valid JSON */
    MANIFEST_ERR_SCHEMA_VERSION,  /* schema_version != 1 */
    MANIFEST_ERR_ARTIFACT_TYPE,   /* missing/wrong artifact_type */
    MANIFEST_ERR_PROFILE_BUNDLE,  /* profile_bundle explicitly unsupported in M0 */
    MANIFEST_ERR_FIELD,           /* missing or wrong-typed required field */
    MANIFEST_ERR_RANGE,           /* field value out of range */
    MANIFEST_ERR_VERSION,         /* invalid semver version */
    MANIFEST_ERR_CHIP,            /* chip mismatch */
    MANIFEST_ERR_BOARD,           /* board_id mismatch */
    MANIFEST_ERR_LAYOUT,          /* partition_layout mismatch (or unknown device layout) */
    MANIFEST_ERR_CONFIG_SCHEMA,   /* device schema outside [min,max] */
    MANIFEST_ERR_BOOTSTRAP,       /* min_bootstrap_version > device bootstrap */
    MANIFEST_ERR_FILE,            /* files[] invalid (count/path/size) */
    MANIFEST_ERR_SHA,             /* sha256 not 64 hex chars */
    MANIFEST_ERR_URL,             /* url not a same-origin absolute path, or unsafe */
    MANIFEST_ERR_SIZE,            /* artifact larger than device slot */
    MANIFEST_ERR_NOT_NEWER,       /* manifest version <= running version */
} manifest_err_t;

typedef struct {
    char path[MANIFEST_PATH_MAX];
    char url[MANIFEST_URL_MAX];
    uint32_t size;
    char sha256[MANIFEST_SHA256_HEX_LEN + 1];
} manifest_file_t;

typedef struct {
    int schema_version;
    char release_id[MANIFEST_RELEASE_MAX];
    char artifact_type[24];
    char version[MANIFEST_VERSION_MAX];
    char chip[MANIFEST_ID_MAX];
    char board_id[MANIFEST_ID_MAX];
    char partition_layout[MANIFEST_ID_MAX];
    long long config_schema_min;
    long long config_schema_max;
    bool has_min_bootstrap;
    char min_bootstrap_version[MANIFEST_VERSION_MAX];
    manifest_file_t files[MANIFEST_MAX_FILES];
    int file_count;
} ota_manifest_t;

/* What the device knows about itself (all filled by firmware at boot). */
typedef struct {
    const char *chip;
    const char *board_id;
    const char *partition_layout; /* NULL/"" = layout unknown -> all updates rejected */
    const char *running_version;
    const char *bootstrap_version; /* NULL = check skipped */
    int config_schema;
    uint32_t slot_size;
} manifest_device_info_t;

/* Parse JSON into out (uses doc as scratch arena; every accepted field is
 * fully copied into out, so out outlives doc independently). */
manifest_err_t manifest_parse(const char *buf, size_t len, mj_doc *doc,
                              ota_manifest_t *out);

/* Static checks against this device. Does NOT check "newer than running". */
manifest_err_t manifest_validate(const ota_manifest_t *m,
                                 const manifest_device_info_t *dev);

/* Version gate: manifest must be strictly newer than running. */
bool manifest_is_newer(const ota_manifest_t *m, const char *running_version);

/* Lowercase-normalized sha compare helper. */
bool manifest_sha_equal(const char *hex_a, const char *hex_b);

const char *manifest_err_name(manifest_err_t e);

#ifdef __cplusplus
}
#endif

#endif /* FW_MANIFEST_H */
