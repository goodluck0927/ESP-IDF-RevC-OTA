# ESP-IDF-RevC-OTA PostgreSQL migration plan

[中文版](PostgreSQL迁移计划书.md)

| Item | Detail |
| --- | --- |
| Version | v1.0 · November 23, 2026 |
| Status | Draft, pending implementation and rehearsal |
| Objective | Move `monitor-server` persistence and existing SQLite records to PostgreSQL, with OTA and telemetry behavior verified |
| Cutover | Use one writer and schedule a maintenance window based on a timed snapshot rehearsal |

## The plan in one minute

SQLite is the current local database file. PostgreSQL is the planned database service. The website and device workflows stay the same. Operators first rehearse using a backup, then schedule a maintenance window to stop writes, copy and verify data, and switch the service. Before production cutover, verify existing firmware downloads, preserved OTA status, live and historical data, and a rehearsed way back.

## 1. Scope

`apps/monitor-server` uses synchronous SQLite access through `better-sqlite3`. The deployment template sets `db_path` to `/var/lib/revc-ota/ota.sqlite3`. Confirm the effective path and schema version in the deployed service before implementation. Repository schema v2 defines the following seven tables. [Database implementation](../apps/monitor-server/src/db.ts) · [Deployment template](../config-templates/monitor-server.json)

| SQLite table | Migration checks |
| --- | --- |
| `ota_releases` | Release ID, unique target and version, manifest, size, SHA-256, and artifact path |
| `ota_active` | Active pointer and release for each chip, board, partition layout, and artifact type |
| `ota_activations` | Activation ID, request hash, result, and release foreign key |
| `ota_reports` | `(attempt_id, status)` key, report data and timestamps, terminal states, and late progress |
| `audits` | Original IDs, event content and timestamps, and the post-import ID sequence |
| `telemetry_messages` | `message_id`, sample hash, source/boot/sequence uniqueness, historical samples, and time indexes |
| `device_latest` | Current sample, boot and sequence, time source, and quality fields for each device |

Firmware images are served from `artifact_dir`. Back up this directory with the database snapshot, and verify the recorded SHA-256, file sizes, and download permissions. If the service moves, verify the artifact path mapping and all active images first. The browser continues to use the existing proxy in the two-VM topology, and devices continue to use the existing HTTP and MQTT contracts. Web Console account, rule, and camera storage follows the existing deployment. [Deployment guide](deployment-guide.en.md)

## 2. Server changes

| Workstream | Design and verification |
| --- | --- |
| Driver and configuration | Use a Node.js `pg` connection pool and parameterized queries. Select SQLite or PostgreSQL explicitly during the migration period, with one backend per running instance. Supply connection settings through restricted server-side configuration, separate schema migration and application roles, and verify TLS for connections across hosts. Bound pool size and connection and query timeouts, expose database readiness, and drain writes before closing the pool. |
| Schema and types | Check in versioned PostgreSQL DDL with the existing keys, uniqueness, indexes, and nullability. Use `BIGINT` for millisecond timestamps and wide integers. Check ranges at the driver boundary and convert fields to the existing API types without silent truncation. Keep JSON payloads as `TEXT` for the first cutover to preserve the stored representation and current hash calculation. Validate legacy 0/1 flags before mapping them to the schema and API. |
| Transactions | Replace direct SQLite calls with asynchronous persistence methods. Run `BEGIN`, business queries, and `COMMIT` or `ROLLBACK` on the same connection. Define concurrency controls for OTA targets, update attempts, and telemetry keys, including concurrent first writes. Classify conflicts by constraint and retry eligible failures at the transaction boundary. |
| OTA publication, activation, and reports | Test publish retries and concurrent publication of the same version. Preserve expected-version checks, activation ID idempotency, report deduplication, and terminal state handling. Lock or use conditional updates in a way that covers first activation. Inject faults around artifact writes and database commits, including cases where the file was written and the commit result is unknown. |
| MQTT telemetry | Keep manual QoS 1 acknowledgments. Write history and update latest state in one transaction, then acknowledge the new sample after commit. Handle database failures as retryable and preserve existing classifications for matching duplicates, conflicting IDs, and terminal rejects. Verify that replayed or out-of-order samples cannot incorrectly replace latest state. Exercise in-flight delivery, session generation during reconnects, changes to gateway boot authority, and backpressure. |

The main entry points are `db.ts`, `app.ts`, `start.ts`, `config.ts`, `releases.ts`, `activation.ts`, `device-api.ts`, `telemetry-store.ts`, and the MQTT ingest path. [Server source](../apps/monitor-server/src/) · [MQTT session implementation](../apps/monitor-server/src/gateway-mqtt-session.ts)

## 3. Data migration and reconciliation

1. **Inventory.** Record the deployed SQLite schema, table counts, database size, peak ingest rate, active targets, and artifact disk usage. Confirm the PostgreSQL host, supported version, disk capacity, and maintenance window. Verify the importer with synthetic data in isolation. Rehearse with an authorized, sanitized representative snapshot or a backup held in a restricted environment.
2. **Create a consistent snapshot.** Use SQLite's online backup interface and run integrity and foreign-key checks. Keep the original snapshot, runtime configuration, artifacts, and previous working release in a restricted backup. Produce the final backup after writers have drained.
3. **Import.** Apply versioned DDL to an empty PostgreSQL database, then batch-load a read-only SQLite snapshot. Load `ota_releases` before dependent tables. Use PostgreSQL `COPY` for large tables where appropriate, with explicit ordering, conversion, and failure behavior. Preserve `device_latest` and historical IDs, then align the audit ID sequence. On failure, discard the dedicated import database and rerun against the same snapshot.
4. **Reconcile.** Compare row counts, key ranges, and per-batch content checksums for all seven tables. Use the same key order, column order, null representation, and normalized types for cross-database checksums. Compare active pointers by target and latest samples by device. Verify readability, file sizes, and hashes for active artifacts, plus any records relevant to resume or retry flows.
5. **Rehearse recovery.** Time import, index creation, reconciliation, startup, and MQTT backlog processing. Restore the PostgreSQL backup in an isolated environment, then rehearse exporting a PostgreSQL snapshot with post-cutover writes into a compatible SQLite database. Use measured results to set the maintenance window, recovery time objective, and acceptable data gap.

## 4. Cutover

1. Verify regression tests, snapshot import, recovery rehearsal, and expected downtime. Confirm the MQTT client ID, durable session, and offline queue capacity. Check retention, buffering, and retry behavior for the broker, gateways, and devices.
2. Pause administrator publish and activation, enter the maintenance window, fence all SQLite writers, and drain accepted transactions. Stop the old OTA service and its MQTT consumer. Record the freeze time and last verifiable write position.
3. Produce the final SQLite snapshot and consistent artifact backup, import into PostgreSQL, and run the reconciliation checks in Section 3. Retain the old snapshot and service release for recovery.
4. Start the service with PostgreSQL while MQTT consumption and HTTP write routes are gated. Verify database readiness, authentication, active pointer and manifest queries, artifact reads, and history. Reopen HTTP writes and resume MQTT consumption after the checks pass. Ensure a single production writer and record when writes resume.
5. Monitor OTA HTTP errors, database connections and lock waits, MQTT ACK latency, ingest backlog, and latest-state updates. Reconcile maintenance-window telemetry and device reports, including identified gaps and replayable data. Use an isolated test target to verify publication, activation, and the applied report. Follow the project's existing authorization and target scope for real-device verification.

## 5. Acceptance and rollback

| Check | Acceptance criteria |
| --- | --- |
| Data consistency | Row counts and content checks pass for all seven tables. Foreign keys and unique constraints hold. Active pointers, artifact hashes, and per-device latest state match. |
| OTA | Preflight, publication, activation, manifest and download, and device reports pass separately. Retries remain idempotent, concurrent activation preserves the expected-version check, and unauthorized requests are rejected. |
| MQTT | Normal, duplicate, conflicting, replayed, and out-of-order samples follow the existing contract. A rollback or database disconnect does not acknowledge a failed new write. Verify history and latest-state ordering after reconnection. |
| Performance and recovery | Compare API P95 latency, write rate, ACK latency, backlog, and disk usage with the SQLite baseline under the same workload. Use rehearsal-backed limits to decide whether to proceed and record measured restore time. |

Adapt the `monitor-server` and `ota-cli` regression suites to exercise PostgreSQL. Add coverage for concurrent first activation, commit failures, artifact compensation, import, and reverse recovery. Existing coverage includes `activation.test.ts`, `releases.test.ts`, `telemetry-store.test.ts`, `telemetry-ingress.test.ts`, and MQTT session and runtime tests. [Server tests](../apps/monitor-server/test/) · [OTA CLI integration test](../tools/ota-cli/test/integration.loopback.test.ts)

Pause the cutover if data differs, an active pointer is wrong, an acknowledgment precedes commit, or a critical path persistently exceeds the thresholds established during rehearsal. Choose the recovery procedure based on whether PostgreSQL accepted writes.

- **Before PostgreSQL accepts writes.** Stop the new service, restore the old configuration and SQLite database, then verify active pointers, artifacts, and the MQTT session before resuming traffic.
- **After PostgreSQL accepts writes.** Pause writes and back up PostgreSQL. Restore PostgreSQL service, or export a verified full snapshot into a fresh compatible SQLite database. Reconcile new releases, activations, reports, audits, telemetry, and artifacts before reopening traffic on the old service. If recent writes are unreadable, recover from available backups and WAL, then account for replayable data and gaps against the approved recovery point.

## 6. Milestones and effort

| Milestone | Deliverable | Preliminary estimate |
| --- | --- | --- |
| Inventory and design | Data volume, performance baseline, topology, and window assumptions | 0.5 day |
| Server and schema | PostgreSQL adapter, configuration, versioned DDL, and transaction tests | 1.5–2.5 days |
| Data tooling and recovery | Importer, cross-database reconciliation, reverse recovery, and rehearsal report | 1–2 days |
| Cutover and acceptance | Cutover record, acceptance evidence, recovery notes, and observations | 1–2 days |

The preliminary effort is **4–7 working days**, subject to database size, peak ingest rate, rehearsal results, and device test scheduling. Size the maintenance window separately using measured times for the final snapshot, import, verification, service recovery, and rollback. The current stage covers the plan and repository review. The isolated rehearsal and production cutover remain pending.
