# Documentation Index

[简体中文](README.md) · [Project README](../README.en.md)

Reviewed on December 1, 2026 against GitCode `main` at source baseline `cfe7603`.

| Task | Guide |
| --- | --- |
| Sign in, inspect devices, work with relays or configure rules | [Project User Guide](project-user-guide.en.md) |
| Run a local demo, deploy to Ubuntu or recover a database | [Deployment Guide](deployment-guide.en.md) |
| Review components, evidence and remaining field checks | [Project Overview](project-overview.en.md) |
| Look up hardware, protocols, data model and acceptance criteria | [Project Design Document](project-design.en.md) |
| Publish, activate and accept C3 firmware per device | [OTA Upgrade Manual](ota-upgrade-manual.en.md) |
| Check firmware versions and device acceptance evidence | [Firmware Version History](version-changelog.en.md) |
| Check console releases and test evidence | [Web Changelog](web-changelog.en.md) |

## Modules

| Module | Chinese | English |
| --- | --- | --- |
| Monitoring web console | [README](../apps/monitor-web/README.md) | [README](../apps/monitor-web/README.en.md) |
| OTA and telemetry backend | [README](../apps/monitor-server/README.md) | [README](../apps/monitor-server/README.en.md) |
| Shared contracts | [README](../packages/contracts/README.md) | [README](../packages/contracts/README.en.md) |
| OTA release CLI | [README](../tools/ota-cli/README.md) | [README](../tools/ota-cli/README.en.md) |
| Modbus simulator | [README](../tools/modbus-simulator/README.md) | [README](../tools/modbus-simulator/README.en.md) |
| ESP32-C3 firmware | [README](../firmware/c3/README.md) | [README](../firmware/c3/README.en.md) |
| ESP8266 relay firmware | [README](../firmware/esp8266-relay/README.md) | [README](../firmware/esp8266-relay/README.en.md) |
| Legacy ESP8266 patch | [README](../firmware/esp8266-legacy/README.md) | [README](../firmware/esp8266-legacy/README.en.md) |
| Optional web host status page | [README](../deploy/hosts/frontend/README.md) | [README](../deploy/hosts/frontend/README.en.md) |

The frontend build produces the [performance budget report](../apps/monitor-web/performance-budget.md) and its JSON companion. Files under `.orca-worker-specs/` record historical reviews. Follow the current guides for installation and operations.

## Maintain and verify documentation

- Keep Chinese and English instructions aligned with source behavior, commands, prerequisites and expected results.
- Check relative links, headings, examples and placeholders. Record local test results and on-site evidence in their respective entries.
- Keep deployment addresses, credentials, device identities and raw logs in restricted operations records.
- Run `npm run typecheck`, `npm test` and `npm run build` from the repository root. Run `python -m unittest discover -s tests -p 'test_*.py'` with the console’s Python dependencies installed.
