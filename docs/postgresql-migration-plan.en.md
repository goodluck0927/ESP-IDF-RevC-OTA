# ESP-IDF-RevC-OTA PostgreSQL migration plan

[中文版](PostgreSQL迁移计划书.md)

| Item | Detail |
| --- | --- |
| Version | v1.2 · November 24, 2026 |
| Status | Local development cutover and backup/restore rehearsal complete. Production cutover pending acceptance. |
| Objective | Move `monitor-server` persistence and existing SQLite records to PostgreSQL, with OTA and telemetry behavior verified |
| Cutover | Use one writer and schedule a maintenance window based on a timed snapshot rehearsal |

## Local implementation record

On November 24, 2026, the local `monitor-server` switched to PostgreSQL on the Windows loopback interface. The final SQLite v2 snapshot and artifact backup were retained. All seven source tables contained zero rows. The importer checked each table's row count and SHA-256. A separate PostgreSQL rehearsal database passed simulated publication, activation, artifact download, report deduplication, and telemetry ingestion. Connection to the Ubuntu PostgreSQL host and physical device acceptance remain pending.

A separate backup and restore rehearsal took place on the same date in an isolated PostgreSQL 18.7 instance. The SQLite snapshot's seven tables were imported into a fresh database. After a new audit write, `pg_dump` and `pg_restore` recovered the database into another empty database. The rehearsal verified the seven table counts and the audit sequence, granted access to the runtime role as documented in Section 5, and started the service with the production `postgres_url_file` configuration. Cross-host TLS and the production cutover remain pending.

From the repository root after `npm ci`, use the database owner's private connection file to import the SQLite snapshot into a fresh test database.

```powershell
$revcSnapshot = (Resolve-Path -LiteralPath 'C:\revc-backup\ota-final.sqlite3' -ErrorAction Stop).Path
$revcOwnerUrl = (Resolve-Path -LiteralPath 'C:\revc-private\postgres-owner.url' -ErrorAction Stop).Path
node --import tsx apps/monitor-server/scripts/migrate-sqlite-to-postgres.mjs "$revcSnapshot" "$revcOwnerUrl"
if ($LASTEXITCODE -ne 0) { throw 'SQLite to PostgreSQL import failed' }
```

After a successful import and the grants in Section 5.3, start the local development service with its own runtime role connection file.

```powershell
$revcAppUrl = (Resolve-Path -LiteralPath 'C:\revc-private\postgres-app.url' -ErrorAction Stop).Path
$env:REVC_OTA_POSTGRES_URL_FILE = $revcAppUrl
try {
    npm run dev:ota
    if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL development server failed' }
} finally {
    Remove-Item Env:REVC_OTA_POSTGRES_URL_FILE
}
```

Use `node --import tsx .dev/start-local-ota-web.mjs` for this computer's existing web console. The launcher reads the saved backend selection and starts the local PostgreSQL cluster if needed. The SQLite snapshot, artifact backup, PostgreSQL backup, and verification report are in `.dev/local-web-runtime/postgres-migration/`.

Before PostgreSQL accepts new writes, roll back by stopping the OTA backend and restoring its SQLite configuration. Once PostgreSQL contains new writes, follow section 5 to preserve the data and restore service from a PostgreSQL backup.

## The plan in one minute

SQLite is the current local database file. PostgreSQL is the planned database service. The website and device workflows stay the same. Operators first rehearse using a backup, then schedule a maintenance window to stop writes, copy and verify data, and switch the service. Before production cutover, verify existing firmware downloads, preserved OTA status, live and historical data, and a tested PostgreSQL restore procedure. Return to the old SQLite snapshot only if PostgreSQL has accepted no new writes.

## 1. Scope

`apps/monitor-server` supports SQLite and PostgreSQL storage. The SQLite backend uses `better-sqlite3`. The deployment template sets `db_path` to `/var/lib/revc-ota/ota.sqlite3`. Confirm the effective path and schema version in the deployed service before implementation. Repository schema v2 defines the following seven tables. [Database implementation](../apps/monitor-server/src/db.ts) · [Deployment template](../config-templates/monitor-server.json)

| SQLite table | Migration checks |
| --- | --- |
| `ota_releases` | Release ID, unique target and version, manifest, size, SHA-256, and artifact path |
| `ota_active` | Active pointer and release for each chip, board, partition layout, and artifact type |
| `ota_activations` | Activation ID, request hash, result, and release foreign key |
| `ota_reports` | `(attempt_id, status)` key, report data and timestamps, terminal states, and late progress |
| `audits` | Original IDs, event content and timestamps, and the post-import ID sequence |
| `telemetry_messages` | `message_id`, sample hash, source/boot/sequence uniqueness, historical samples, and time indexes |
| `device_latest` | Current sample, boot and sequence, time source, and quality fields for each device |

Firmware images are served from `artifact_dir`. Back up this directory with the database snapshot, and verify the recorded SHA-256, file sizes, and download permissions. If the service moves, verify the artifact path mapping and all active images first. The browser continues to use the existing proxy when the web and console services run on separate hosts, and devices continue to use the existing HTTP and MQTT contracts. Web Console account, rule, and camera storage follows the existing deployment. [Deployment guide](deployment-guide.en.md)

## 2. Server changes

| Workstream | Design and verification |
| --- | --- |
| Driver and configuration | Use a Node.js `pg` connection pool and parameterized queries. Select SQLite or PostgreSQL explicitly during the migration period, with one backend per running instance. Supply connection settings through restricted server-side configuration, separate schema migration and application roles, and verify TLS for connections across hosts. Bound pool size and connection and query timeouts, expose database readiness, and drain writes before closing the pool. |
| Schema and types | Check in versioned PostgreSQL DDL with the existing keys, uniqueness, indexes, and nullability. Use `BIGINT` for millisecond timestamps and wide integers. Check ranges at the driver boundary and convert fields to the existing API types without silent truncation. Keep JSON payloads as `TEXT` for the first cutover to preserve the stored representation and current hash calculation. Validate legacy 0/1 flags before mapping them to the schema and API. |
| Transactions | Replace direct SQLite calls with asynchronous persistence methods. Run `BEGIN`, business queries, and `COMMIT` or `ROLLBACK` on the same connection. A transaction-level advisory lock serializes writes, including first writes for new targets or sample keys. Test concurrent writes, transaction rollback, and caller retries. |
| OTA publication, activation, and reports | Test publish retries and concurrent publication of the same version. Preserve expected-version checks, activation ID idempotency, report deduplication, and terminal state handling. Lock or use conditional updates in a way that covers first activation. Inject faults around artifact writes and database commits, including cases where the file was written and the commit result is unknown. |
| MQTT telemetry | Keep manual QoS 1 acknowledgments. Write history and update latest state in one transaction, then acknowledge the new sample after commit. Handle database failures as retryable and preserve existing classifications for matching duplicates, conflicting IDs, and terminal rejects. Verify that replayed or out-of-order samples cannot incorrectly replace latest state. Exercise in-flight delivery, session generation during reconnects, changes to gateway boot authority, and backpressure. |

The main entry points are `db.ts`, `app.ts`, `start.ts`, `config.ts`, `releases.ts`, `activation.ts`, `device-api.ts`, `telemetry-store.ts`, and the MQTT ingest path. [Server source](../apps/monitor-server/src/) · [MQTT session implementation](../apps/monitor-server/src/gateway-mqtt-session.ts)

## 3. Data migration and reconciliation

1. **Inventory.** Record the deployed SQLite schema, table counts, database size, peak ingest rate, active targets, and artifact disk usage. Confirm the PostgreSQL host, supported version, disk capacity, and maintenance window. Verify the importer with synthetic data in isolation. Rehearse with an authorized, sanitized representative snapshot or a backup held in a restricted environment.
2. **Create a consistent snapshot.** Use SQLite's online backup interface and run integrity and foreign-key checks. Keep the original snapshot, runtime configuration, artifacts, and previous working release in a restricted backup. Produce the final backup after writers have drained.
3. **Import.** The importer checks for a dedicated, empty UTF-8 database. It applies versioned DDL and inserts batches from the read-only SQLite snapshot in one transaction. It loads `ota_releases` first, followed by dependent and other tables. It preserves `device_latest` and historical IDs and aligns the audit ID sequence. It verifies row counts and content SHA-256 in primary-key order before commit. If it fails, follow Section 5.2.
4. **Reconcile.** Retain the row counts and content SHA-256 reconciliation for all seven tables. The importer uses the same key order, column order, null representation, and normalized types on both databases. Compare active pointers by target and latest samples by device. Verify readability, file sizes, and hashes for active artifacts, plus any records relevant to resume or retry flows.
5. **Rehearse recovery.** Time import, index creation, reconciliation, startup, and MQTT backlog processing. Restore the PostgreSQL backup in an isolated environment. Include synthetic post-cutover writes in the rehearsal. Use measured results to set the maintenance window, recovery time objective, and acceptable data gap.

## 4. Cutover

1. Verify regression tests, snapshot import, recovery rehearsal, and expected downtime. Confirm the MQTT client ID, durable session, and offline queue capacity. Check retention, buffering, and retry behavior for the broker, gateways, and devices.
2. Pause administrator publish and activation, enter the maintenance window, fence all SQLite writers, and drain accepted transactions. Stop the old OTA service and its MQTT consumer. Follow the checklist in Section 5.2 and record the freeze time and last verifiable write position.
3. Produce the final SQLite snapshot and consistent artifact backup, import into PostgreSQL, and run the reconciliation checks in Section 3. Retain the old snapshot and service release for recovery.
4. Start the service with PostgreSQL while MQTT consumption and HTTP write routes are gated. Verify database readiness, authentication, active pointer and manifest queries, artifact reads, and history. Use the gates in Section 5.6 to reopen HTTP and MQTT traffic, keep one production writer, and record when writes resume.
5. Monitor OTA HTTP errors, database connections and lock waits, MQTT ACK latency, ingest backlog, and latest-state updates. Reconcile maintenance-window telemetry and device reports, including identified gaps and replayable data. Use an isolated test target to verify publication, activation, and the applied report. Follow the project's existing authorization and target scope for real-device verification.

## 5. Acceptance and rollback

| Check | Acceptance criteria |
| --- | --- |
| Data consistency | Row counts and content checks pass for all seven tables. Foreign keys and unique constraints hold. Active pointers, artifact hashes, and per-device latest state match. |
| OTA | Preflight, publication, activation, manifest and download, and device reports pass separately. Retries remain idempotent, concurrent activation preserves the expected-version check, and unauthorized requests are rejected. |
| MQTT | Normal, duplicate, conflicting, replayed, and out-of-order samples follow the existing contract. A rollback or database disconnect does not acknowledge a failed new write. Verify history and latest-state ordering after reconnection. |
| Performance and recovery | Compare API P95 latency, write rate, ACK latency, backlog, and disk usage with the SQLite baseline under the same workload. Use rehearsal-backed limits to decide whether to proceed and record measured restore time. |

Adapt the `monitor-server` and `ota-cli` regression suites to exercise PostgreSQL. Add coverage for concurrent first activation, commit failures, and artifact compensation. Retain the evidence from the import and PostgreSQL backup and restore rehearsals. Existing coverage includes `activation.test.ts`, `releases.test.ts`, `telemetry-store.test.ts`, `telemetry-ingress.test.ts`, and MQTT session and runtime tests. [Server tests](../apps/monitor-server/test/) · [OTA CLI integration test](../tools/ota-cli/test/integration.loopback.test.ts)

Pause the cutover if data differs, an active pointer is wrong, an acknowledgment precedes commit, or a critical path persistently exceeds the thresholds established during rehearsal. Choose the recovery procedure based on whether PostgreSQL accepted writes.

### 5.1 Ubuntu prerequisites and roles

- **Database host.** Enable PostgreSQL TLS and limit network access to the OTA service host and authorized import and backup hosts. Configure `hostssl` and SCRAM authentication in `pg_hba.conf` for the relevant sources, databases, and roles. Issue a certificate that covers the connection hostname and install the full certificate chain. Verify DNS, connectivity, certificate trust, and hostname matching from the actual client hosts first.
- **OTA service host.** Run `npm ci` in the full release directory at `/opt/revc-app/current` with the Node.js and npm versions required by the repository. Keep `tsx` and verify that `better-sqlite3` loads on the host. Prepare `sqlite3`, the PostgreSQL client tools, GNU `tar`, and `sha256sum`. Use a `pg_dump` major version at least as new as the source server, use the matching `pg_restore` version, and restore to the same server major version or a compatible version tested in rehearsal.
- **Separate identities.** `revc_owner` owns the database and handles import, backup, restore, and grants. `revc_runtime` is the application login. It needs neither superuser or database-creation privileges nor membership in the owner role. Run the role creation example as an administrator on the database host and enter each role's password at the prompt. For existing roles, verify attributes and memberships before reuse.

```sh
sudo -u postgres psql -d postgres -X -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE revc_owner LOGIN;
CREATE ROLE revc_runtime LOGIN;
\password revc_owner
\password revc_runtime
SQL
```

Create a dedicated empty UTF-8 database on the database host. The example uses `revc_ota` for import. For recovery, set `revc_db` to `revc_ota_recovery` and run this database creation block again. A fresh database lets the importer check the target and avoids overwriting an existing database during restore.

```sh
set -eu
revc_db=revc_ota
sudo -u postgres psql -d postgres -X -v ON_ERROR_STOP=1 -v revc_db="$revc_db" <<'SQL'
CREATE DATABASE :"revc_db" OWNER revc_owner ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE :"revc_db" FROM PUBLIC;
SQL
sudo -u postgres psql -d "$revc_db" -X -v ON_ERROR_STOP=1 \
  -c 'REVOKE CREATE ON SCHEMA public FROM PUBLIC'
```

- **Node.js connection files.** Prepare the owner file at `/etc/revc-ota/private/postgres-owner.url` and the runtime file at `/etc/revc-ota/postgres-app.url`. Each file contains one `postgresql://<user>:<encoded-password>@<db-host>:5432/<database>` URL with percent-encoded special characters in credentials. Leave out query parameters and fragments. Restrict the owner file to the import operator and the runtime file to authorized maintainers and the OTA service account. Example permissions are `0600` and `root:revc-ota 0640`, respectively. Restrict parent directories as well. Use only file paths in commands and tickets.
- **CA and libpq.** Node.js verifies certificates for cross-host PostgreSQL connections and uses the local connection policy for loopback addresses. Use a DNS name that matches the certificate for cross-host URLs. If using a private CA, keep its PEM file readable by the Node.js account and under the control of a trusted maintainer. The account running `psql`, `pg_dump`, and `pg_restore` also needs a private `~/.pg_service.conf` and a `0600` password file. Define `revc-import-owner`, `revc-source-owner`, and `revc-restore-owner` with `host`, `port`, `dbname`, `user`, `sslmode=verify-full`, `sslrootcert`, and `passfile`. Point them at the prepared import database, frozen PostgreSQL source, and new recovery database respectively. Add password file entries for the actual connections. Start with `psql --dbname='service=revc-import-owner' -X -c '\conninfo'` under the applicable account to check the target and TLS. Verify libpq connectivity, the cross-host Node.js import, and startup under the runtime role separately.

### 5.2 Decision before stopping writes and Ubuntu import

- **Proceed to the maintenance window** once a representative snapshot import, restore, and application startup have been rehearsed, measured durations meet the window and recovery objectives, and disk can hold the snapshot, artifacts, and new database. Check network access, TLS for both clients, roles, and CA paths in advance. Identify writes through the web proxy, direct device connections, maintenance scripts, background services, and MQTT. Prepare a way to block each path and reconcile or replay its backlog. For in-flight OTA, wait for a terminal status or record the devices, attempt IDs, and report retry limits. Keep the old service writable and reschedule if a critical prerequisite fails.
- **Confirm that writes are frozen.** Record the UTC freeze time, last verifiable report and telemetry positions, and pending replay range. Block writes through the proxy and direct device endpoint. Stop independent writers and OTA MQTT consumption, drain accepted writes, stop the old `revc-ota.service`, and verify that no other process can update the database or artifacts. If a writer is found during checks, finish fencing it and take a new snapshot and artifact backup.

Run this Bash example on the OTA service host as an operator authorized to read SQLite, the artifacts, and the owner URL file. Create `/var/backups/revc-ota` in advance with write access restricted to the operator. Substitute the actual `db_path` and `artifact_dir` and prepare the release and dependencies using the deployment guide. The SQLite CLI `.backup` creates a standalone snapshot that includes committed WAL data. Also keep the frozen service settings and release version in the restricted backup, and confirm that the import database and snapshot belong to the same cutover.

```sh
set -eu
umask 077
revc_source=/var/lib/revc-ota/ota.sqlite3
revc_artifacts=/var/lib/revc-ota/artifacts
revc_owner_url=/etc/revc-ota/private/postgres-owner.url
revc_snapshot_dir=$(mktemp -d /var/backups/revc-ota/sqlite.XXXXXXXX)
revc_snapshot="$revc_snapshot_dir/ota-final.sqlite3"
test -r "$revc_source"
test -r "$revc_owner_url"
sqlite3 -batch -bail -readonly "$revc_source" ".backup '$revc_snapshot'"
revc_integrity=$(sqlite3 -batch -bail -readonly "$revc_snapshot" 'PRAGMA integrity_check;')
revc_fk_errors=$(sqlite3 -batch -bail -readonly "$revc_snapshot" 'PRAGMA foreign_key_check;')
test "$revc_integrity" = ok
test -z "$revc_fk_errors"
tar -C "$(dirname "$revc_artifacts")" -czf "$revc_snapshot_dir/artifacts.tar.gz" "$(basename "$revc_artifacts")"
(cd "$revc_snapshot_dir" && sha256sum ota-final.sqlite3 artifacts.tar.gz > SHA256SUMS)
printf 'Snapshot and artifact backup: %s\n' "$revc_snapshot_dir"
cd /opt/revc-app/current
# Private CA only. Omit this export when the Node.js default trust store suffices.
export NODE_EXTRA_CA_CERTS=/etc/revc-ota/postgres-ca.pem
node --import tsx apps/monitor-server/scripts/migrate-sqlite-to-postgres.mjs \
  "$revc_snapshot" "$revc_owner_url" > "$revc_snapshot_dir/import-report.json"
cat "$revc_snapshot_dir/import-report.json"
```

The report includes the schema version, counts and SHA-256 values for the seven tables, and `nextAuditId`. Check the exit status and report. Record elapsed time for import, reconciliation, and artifact backup. If the result is uncertain, check the target state first. Retry only against a fresh dedicated database and retain the frozen snapshot and failure evidence.

### 5.3 Grants and production configuration

Have the target database owner apply these grants after import or restore and offline reconciliation. Use `revc-import-owner` for import and set `revc_target_service` to `revc-restore-owner` for recovery. Verify which database the libpq service name points to before running the block. Substitute the runtime role name in the SQL if it differs.

```sh
set -eu
revc_target_service=revc-import-owner
psql --dbname="service=$revc_target_service" -X -v ON_ERROR_STOP=1 --single-transaction -f - <<'SQL'
SELECT current_database() AS revc_target_db \gset
GRANT CONNECT ON DATABASE :"revc_target_db" TO revc_runtime;
GRANT USAGE ON SCHEMA public TO revc_runtime;
GRANT SELECT ON public.revc_schema_version TO revc_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ota_releases, public.ota_active,
  public.ota_activations, public.ota_reports, public.audits,
  public.telemetry_messages, public.device_latest TO revc_runtime;
GRANT USAGE, SELECT ON SEQUENCE public.audits_id_seq TO revc_runtime;
SQL
```

In `/etc/revc-ota/server.json` on the OTA service host, replace `db_path` with `"postgres_url_file": "/etc/revc-ota/postgres-app.url"`. Configure exactly one backend. Keep the existing `artifact_dir` for the initial cutover and verify read/write access for the OTA service account. Retain the production HTTPS, service token, and device registry settings. If the database uses a private CA, add this environment setting in a systemd drop-in for `revc-ota.service`. Run `sudo systemctl daemon-reload` and use the controlled startup or restart in Section 5.6 so Node.js reads the CA at process startup.

```ini
[Service]
Environment=NODE_EXTRA_CA_CERTS=/etc/revc-ota/postgres-ca.pem
```

### 5.4 Rollback decision

| PostgreSQL state after the freeze | Action |
| --- | --- |
| Write paths stayed closed and the database contains only imported records | Stop the new service. Restore the old release, SQLite configuration, frozen snapshot, and matching artifacts. Keep the originals and restore writable copies. Reopen traffic using Section 5.6. |
| PostgreSQL accepted a new release, activation, report, telemetry sample, or audit write, or the state is uncertain | Keep writes frozen. Preserve the current PostgreSQL database with artifacts from the same freeze point. Restore to a fresh database using Section 5.5, then reopen traffic using Section 5.6. If rolling back the application version, use a build that supports the restored PostgreSQL schema. |

After any write path or MQTT consumption is enabled, assume new writes may exist until the evidence confirms otherwise. Use PostgreSQL backups for production recovery. The current importer provides no PostgreSQL-to-SQLite recovery procedure.

### 5.5 PostgreSQL backup and restore

Repeat the fencing and drain steps in Section 5.2 and keep the sole writing instance stopped. Run the following on the OTA service host under an operator with access to the backup directory, the artifacts, and the owner connection settings. Confirm that `revc-source-owner` points at the frozen source. Set the actual `artifact_dir` in the example and carry its basename through the restore step. Capture the database archive and artifacts at the same freeze point. Keep the backup, matching service settings, release version, and freeze position in restricted storage.

```sh
set -eu
umask 077
sudo systemctl stop revc-ota.service
revc_artifacts=/var/lib/revc-ota/artifacts
revc_backup=$(mktemp -d /var/backups/revc-ota/postgres.XXXXXXXX)
printf 'Backup directory: %s\n' "$revc_backup"
cat > "$revc_backup/reconcile.sql" <<'SQL'
SELECT 'schema_version', version FROM public.revc_schema_version WHERE singleton = 1;
SELECT 'ota_releases', count(*) FROM public.ota_releases;
SELECT 'ota_active', count(*) FROM public.ota_active;
SELECT 'ota_activations', count(*) FROM public.ota_activations;
SELECT 'ota_reports', count(*) FROM public.ota_reports;
SELECT 'audits', count(*) FROM public.audits;
SELECT 'telemetry_messages', count(*) FROM public.telemetry_messages;
SELECT 'device_latest', count(*) FROM public.device_latest;
SELECT 'audit_max_id', coalesce(max(id)::text, '(none)') FROM public.audits;
SELECT 'audit_sequence', last_value, is_called FROM public.audits_id_seq;
SQL
psql --dbname='service=revc-source-owner' -X -v ON_ERROR_STOP=1 -At \
  -f "$revc_backup/reconcile.sql" > "$revc_backup/source-check.txt"
pg_dump --dbname='service=revc-source-owner' --format=custom --no-acl \
  --file="$revc_backup/ota.pgcustom"
pg_restore --list "$revc_backup/ota.pgcustom" > "$revc_backup/ota.contents"
tar -C "$(dirname "$revc_artifacts")" -czf "$revc_backup/artifacts.tar.gz" "$(basename "$revc_artifacts")"
(cd "$revc_backup" && sha256sum ota.pgcustom ota.contents artifacts.tar.gz reconcile.sql source-check.txt > SHA256SUMS)
```

Confirm that `revc-restore-owner` points at the fresh `revc_ota_recovery` database from Section 5.1 and that its server major version is compatible. Set `revc_backup` to the actual backup directory. Run as an operator allowed to create a new directory under `/var/lib/revc-ota`. Extract into a separate artifact directory and retain the source database and artifacts.

```sh
set -eu
umask 077
revc_backup=/var/backups/revc-ota/postgres.REPLACE_ME
(cd "$revc_backup" && sha256sum -c SHA256SUMS)
revc_restore_root=$(mktemp -d /var/lib/revc-ota/recovery.XXXXXXXX)
pg_restore --dbname='service=revc-restore-owner' --no-owner --no-acl \
  --exit-on-error --single-transaction "$revc_backup/ota.pgcustom"
psql --dbname='service=revc-restore-owner' -X -v ON_ERROR_STOP=1 -At \
  -f "$revc_backup/reconcile.sql" > "$revc_restore_root/restored-check.txt"
cmp "$revc_backup/source-check.txt" "$revc_restore_root/restored-check.txt"
tar --no-same-owner -xzf "$revc_backup/artifacts.tar.gz" -C "$revc_restore_root"
printf 'Recovered artifacts: %s/artifacts\n' "$revc_restore_root"
```

Expect `cmp` to produce no output and return 0. This verifies the schema version, seven table counts, maximum audit ID, and audit sequence `last_value` and `is_called`. Preserve the sequence state for the next audit insert. Then compare active targets and release IDs, recent device reports, per-device latest state, and historical samples. Check the size and SHA-256 of `artifact_dir/<release_id>/<filename>` against each manifest. Give the OTA service account the required directory traversal and artifact read/write access. After reconciliation, apply the grants in Section 5.3 and point the runtime URL file and `artifact_dir` at the recovered pair. If the frozen source is inaccessible, use the last tested matching database and artifact backup with an accepted recovery point, and record the recovery point, data gap, and data that can actually be replayed.

### 5.6 Read and write gates after recovery

1. **Read-only checks.** Keep write methods blocked at the web proxy and direct OTA endpoint, including publish, activate, and `POST /device/v1/ota/reports`. Keep normal device polling fenced so devices cannot start an upgrade while reports are blocked. Keep a private copy of the full configuration. Temporarily remove `mqtt_config_file` from the `server.json` used by the unit and start the sole instance with `sudo systemctl start revc-ota.service`. From authorized test clients, verify TLS, `GET /healthz` returning `200`, allowed and rejected requests, active and manifest behavior by compatibility target, downloaded file hashes, existing reports, latest telemetry, and history. Check telemetry through its existing service endpoints. If read checks fail, keep writes frozen and follow Section 5.4.
2. **Controlled writes.** Record the UTC time the first gate opens and confirm exactly one writable instance. Allow HTTP writes only for an isolated test target first. Verify publish, activate, report persistence, and retry deduplication. Restore `mqtt_config_file` and restart the same instance with `sudo systemctl restart revc-ota.service`, using the approved MQTT client ID. Verify that new or authorized replayed messages are acknowledged after database commit. Check the oldest backlog and the latest sample, and record any gap that cannot be replayed. Count these test writes in the rollback decision.
3. **Normal traffic.** Reopen normal device reads and reports and administrator writes after the controlled tests and service metrics pass. During the observation window, check error rates, ACK latency, backlog, active pointers, and latest samples. If a critical check fails, re-fence the relevant writers, preserve evidence, and follow Section 5.4.

## 6. Milestones and effort

| Milestone | Deliverable | Preliminary estimate |
| --- | --- | --- |
| Inventory and design | Data volume, performance baseline, topology, and window assumptions | 0.5 day |
| Server and schema | PostgreSQL adapter, configuration, versioned DDL, and transaction tests | 1.5–2.5 days |
| Data tooling and recovery | Importer, cross-database reconciliation, PostgreSQL backup and restore, and rehearsal report | 1–2 days |
| Cutover and acceptance | Cutover record, acceptance evidence, recovery notes, and observations | 1–2 days |

The preliminary effort is **4–7 working days**, subject to database size, peak ingest rate, rehearsal results, and device test scheduling. Size the maintenance window separately using measured times for the final snapshot, import, verification, service recovery, and rollback. The local development database has been imported and switched over. Production capacity, live MQTT, restore timing, and the cutover window still require acceptance.
