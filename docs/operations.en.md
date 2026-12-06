# Operations, Acceptance, and Recovery

[简体中文](operations.md) · [Architecture](architecture.en.md) · [Deployment](deployment-guide.en.md) · [OTA manual](ota-upgrade-manual.en.md)

Use this page to order checks during release, recovery, and handoff. Mark each row Passed, Failed, or Pending and record the environment, command or observation, result, and redacted evidence.

## Acceptance by connection

| Check | Pass condition | First checks on failure |
| --- | --- | --- |
| Web entry | HTTPS certificate matches the hostname, index and existing hashed assets are readable, and missing assets return 404 | Active Nginx site, certificate, release directory, and caching |
| Flask sessions | Anonymous session returns `user:null`, protected views reject anonymous requests, and limited accounts can use only authorized objects | Same-origin proxy, cookie properties, Origin and CSRF checks, account role, and object ownership |
| C3 acquisition and MQTT | Each endpoint shows fresh valid data, and disconnection and stale data are distinguishable from valid values | RS485 and registers, device clock, EMQX listener and permissions, and console ingestion |
| ESP8266 relay | On an isolated load, verify the applicable control mode, correlated report, and physical output | Fresh status, session and sequence, listener ACL, and GPIO level |
| OTA service | Check `/healthz`, then check release records, active pointer, the enrolled test device manifest, and artifact hash separately | DB/schema, TLS hostname and CA, device enrollment, compatibility target, and `artifact_dir` |
| C3 OTA | The test device reports `applied` for the target version and resumes valid telemetry | Active, time and configured CA, artifact/partition compatibility, device self-check, and report delivery |
| Video and inference | The live frame is fresh, the model returns a valid result for the calibrated region, and invalid observations follow the configured unknown or rejection behavior | Stream, media permissions, inference mTLS, model, and calibrated region |
| Data recovery | The database, artifacts, and essential reads and writes agree with the recovery point in an isolated target | Identify the data owner below and verify the freeze point and its configuration |

## Backup and recovery scope

| Data | Back up | Verify after recovery |
| --- | --- | --- |
| Console | `CONSOLE_STATE_DIR` and protected configuration references | Sign-in, rules, device ownership, and camera configuration. Recheck sessions as needed. |
| Console sensor history | Separate PostgreSQL `sensor_history` | Counts, endpoints, and time range. Browser charts start with new samples after restart. |
| Fastify OTA and gateway telemetry | OTA database and `artifact_dir` at the same freeze point | Schema, active, reports, telemetry, audit records, and artifact sizes and SHA-256 |
| Application and web host | Release, static assets, and active proxy configuration | Index, hashed assets, and API for the same release |

An OTA write freeze covers publishes, activations, reports, and MQTT writes. Isolate normal device polling while reports are blocked. Verify recovery in isolation, then reopen read-only access, controlled writes, and normal traffic in that order. [PostgreSQL recovery gates](deployment-guide.en.md#postgresql)

## OTA database update and rollback

- The current source uses schema v3. SQLite migrates when the service opens it. Initialize an empty PostgreSQL target using the importer and a v3 SQLite snapshot. For an existing PostgreSQL v2 database, the database owner applies the v3 migration after freezing writes, backing up, and rehearsing in isolation. [Deployment guide](deployment-guide.en.md#postgresql)
- An OTA recovery check covers both the active pointer and the device. A device already running a higher version still enforces its version gate and self-check. Stop expanding the upgrade if a device fails, rolls back, or does not report, then use the recovery instructions. [OTA manual](ota-upgrade-manual.en.md)
- Fastify sweeps OTA reports and telemetry messages according to `retention_days`. The default is 90 days. It sweeps on startup and hourly. Preserve required evidence according to retention and backup settings. [Service configuration](../apps/monitor-server/README.en.md)

## Local verification

Run from the repository root. Build in a separate checkout or worktree if you need to preserve the current frontend outputs and performance reports.

```sh
npm run typecheck
npm test
npm run build
python -m unittest discover -s tests -p 'test_*.py'
node --test tools/modbus-simulator/*.test.mjs
```

Local tests cover code, contracts, and failure paths. Record target firmware builds, flashing, loaded relays, cross-host TLS, broker behavior, and database recovery separately. [C3 test guide](../firmware/c3/README.en.md) · [Project overview](project-overview.en.md)
