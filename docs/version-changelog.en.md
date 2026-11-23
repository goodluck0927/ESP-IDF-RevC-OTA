# Version Changelog

Language: **English** · [简体中文](版本升级记录.md)

This document **tracks every C3 firmware version upgrade**, forming a traceable version history. Every time a new version is published or activated through OTA, you should add one entry here.

All entries are desensitized records and contain no real device IDs, tokens, private keys, or full firmware bytes.

## 1. Recording Convention

Record one line per version upgrade using the fields below. **Always append new entries to the end of the table; never modify historical rows.**

| Field | Description | Example |
| --- | --- | --- |
| Version | SemVer, identical to the version in the manifest | `0.1.34` |
| Release ID | Unique identifier, format `<series>-<version>-r<seq>` | `revc-m1-0.1.34-r1` |
| Release date | Date the firmware was uploaded to the server | `2026-11-20` |
| Release time | Exact publish time for precise tracing | `2026-11-20 14:30` |
| Type | `official` / `diagnostic` / `rollback` | `official` |
| Changes | Key changes in this version vs. the previous one | Added CO2 threshold alarm, etc. |
| Compatibility target | Chip / board / partition layout | `esp32c3 / revc-v1 / legacy-c3-4m-v1` |
| Status | `published` / `activated` / `applied` / `rolled_back` | `activated` |
| Operator | Person who performed the publish/activation | `authorized operator` |

> **Status values:**
> - published: firmware uploaded to OTA server storage, device has not received it yet
> - activated: the active pointer moved to this version; the device starts downloading
> - applied: device reported `applied`; the upgrade is truly complete
> - rolled_back: this version was rolled back and is no longer the active version

## 2. Entry Template

When adding a new version, copy the line below and fill it in (keep the column order):

```markdown
| <version> | <release-id> | <date> | <time> | <type> | <changes> | <compatibility-target> | <status> | <operator> |
```

## 3. Version History

The following is the release history actually recorded by the platform (data comes from the OTA backend database; the compatibility target is uniformly `esp32c3 / revc-v1 / legacy-c3-4m-v1`). The "Changes" column is filled in by maintainers based on actual changes; historical versions whose changes cannot be traced are marked "TBD".

| Version | Release ID | Date | Time | Type | Changes | Status | Operator |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0.1.15 | revc-m1-0.1.15-r1 | 2026-11-18 | 20:38 | official | TBD | published | TBD |
| 0.1.16 | revc-m1-0.1.16-r1 | 2026-11-18 | 20:58 | official | TBD | published | TBD |
| 0.1.17 | revc-m1-0.1.17-diagnostic-r1 | 2026-11-18 | 21:07 | diagnostic | Diagnostic build | published | TBD |
| 0.1.18 | revc-m1-0.1.18-diagnostic-r1 | 2026-11-18 | 21:14 | diagnostic | Diagnostic build | published | TBD |
| 0.1.19 | revc-m1-0.1.19-r1 | 2026-11-18 | 22:29 | official | TBD | published | TBD |
| 0.1.20 | revc-m1-0.1.20-r1 | 2026-11-18 | 23:08 | official | TBD | published | TBD |
| 0.1.21 | revc-m1-0.1.21-r1 | 2026-11-18 | 23:49 | official | TBD | published | TBD |
| 0.1.22 | revc-m1-0.1.22-r1 | 2026-11-19 | 01:55 | official | TBD | published | TBD |
| 0.1.23 | revc-m1-0.1.23-r1 | 2026-11-19 | 02:23 | official | TBD | published | TBD |
| 0.1.24 | revc-m1-0.1.24-r1 | 2026-11-19 | 02:51 | official | TBD | published | TBD |
| 0.1.25 | revc-m1-0.1.25-r1 | 2026-11-19 | 03:00 | official | TBD | published | TBD |
| 0.1.26 | revc-m1-0.1.26-r1 | 2026-11-19 | 03:05 | official | TBD | published | TBD |
| 0.1.27 | revc-m1-0.1.27-r1 | 2026-11-19 | 03:14 | official | TBD | published | TBD |
| 0.1.28 | revc-m1-0.1.28-r1 | 2026-11-19 | 03:24 | official | TBD | published | TBD |
| 0.1.29 | revc-m1-0.1.29-r1 | 2026-11-19 | 03:36 | official | TBD | published | TBD |
| 0.1.30 | revc-m1-0.1.30-r1 | 2026-11-19 | 03:59 | official | TBD | published | TBD |
| 0.1.31 | revc-m1-0.1.31-r1 | 2026-11-19 | 08:59 | official | TBD | published | TBD |
| 0.1.32 | revc-m1-0.1.32-r1 | 2026-11-19 | 10:19 | official | TBD | published | TBD |
| **0.1.33** | **revc-m1-0.1.33-r1** | **2026-11-20** | **13:17** | **official** | **Real OTA upgrade loop closed: device reported applied; telemetry recovered** | **applied** | **TBD** |

## 4. Last Recorded Active Version

| Item | Value |
| --- | --- |
| Active version at verification | **0.1.33** |
| Active release ID at verification | revc-m1-0.1.33-r1 |
| Activation time | 2026-11-20 13:17 |
| Compatibility target | esp32c3 / revc-v1 / legacy-c3-4m-v1 |

> This version completed a real upgrade on 2026-11-20; the device reported `applied`, platform telemetry recovered. This is a historical observation. Query active and the actual running firmware again before an update. A local 0.1.34 candidate was prepared and device verification is pending.

## 5. How to Use

1. **After publishing a new version**: append a row at the end of the "Version History" table with status `published`.
2. **After activating a new version**: change the corresponding row's status to `activated` and add the activation time.
3. **After the device reports applied**: update the status to `applied`, confirming the upgrade loop is closed.
4. **On rollback**: mark the row's status as `rolled_back` and record the rollback target version.
5. For the full operation steps, validation, and troubleshooting of each upgrade, see the [OTA Upgrade Operation Manual](ota-upgrade-manual.en.md).

## 6. Notes

- The version number must be **exactly consistent** with the app descriptor version inside the firmware image and the `version` in the manifest.
- Under the same compatibility target, **version numbers must not repeat** (the database enforces a unique constraint on `chip + board_id + partition_layout + artifact_type + version`).
- Append new versions in order. Fill in verified milestones in the existing row and add a note when correcting historical data.
- This document contains no real credentials, device IDs, or firmware bytes; it records version and change information only.
