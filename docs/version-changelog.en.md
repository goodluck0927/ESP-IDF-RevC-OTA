# Firmware Version History

Languages: [中文](版本升级记录.md) | **English**

This is a sanitized record of C3 evidence for `esp32c3 / revc-v1 / legacy-c3-4m-v1 / application`. Before operating, query current active and the actual running version separately. [OTA Upgrade Manual](ota-upgrade-manual.en.md)

The 2026-11-27 releases `5660e72` / `52c252a` were frontend and console-history changes; they did not publish new firmware and do not change the C3 application conclusion in this table. Live application and telemetry recovery for 0.1.34 still require per-device acceptance.

| Version | Record date | Known outcome |
| --- | --- | --- |
| 0.1.15–0.1.21 | 2026-11-18 | Stored. 0.1.17 and 0.1.18 were diagnostic builds. Specific changes and per-device application evidence for the other versions remain unconfirmed. |
| 0.1.22–0.1.32 | 2026-11-19 | Stored. Specific changes and per-device application evidence remain unconfirmed. |
| 0.1.33 | 2026-11-20 | Active pointed to this version at the time. A device upgraded from 0.1.32 reported `applied`, and platform telemetry recovered. |
| 0.1.34 | 2026-11-27 | Still local candidate material; that day's release contained no firmware. Recheck active and live application before operating. |

Use per-device evidence for firmware candidates. See the [C3 module](../firmware/c3/README.en.md) and [operations checks](operations.en.md#acceptance-by-connection) for production hardening and OTA TLS prerequisites.

## Record a New Upgrade

Keep the release ID, activation ID, compatibility target, operator, and times in a restricted operations record. Copy the template below and use the manual's acceptance table for per-device evidence. Keep the project summary to sanitized versions, changes, confirmed outcomes, and outstanding checks.

```markdown
| <version> | <release ID> | <type> | <changes> | <compatibility target> | <stage outcomes and times> | <operator> |
```

- **Stored** records the publishing receipt. A version must be unique for its compatibility target and match the app descriptor and manifest.
- **Activated** records the pointer and activation outcome. **Applied on device** records the `applied` report and telemetry for that device. Keep other devices pending confirmation until they pass acceptance.
- **Pointer restored** records the recovery target and active lookup result. **Device rolled back** records that device's `rolled_back` report and actual running version after recovery.
