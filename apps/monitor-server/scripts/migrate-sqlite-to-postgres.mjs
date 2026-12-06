import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3 } from '../src/db.ts';
import { POSTGRES_SCHEMA_V1, POSTGRES_SCHEMA_V2, POSTGRES_SCHEMA_V3 } from '../src/postgres-schema.ts';
import { createPostgresPool } from '../src/storage.ts';

const migrations = [POSTGRES_SCHEMA_V1, POSTGRES_SCHEMA_V2, POSTGRES_SCHEMA_V3];
const schemaVersion = migrations.length;
const batchSize = 256;
const maxInt64 = 9223372036854775807n;
// ota_releases precedes both foreign key dependents.
const importOrder = [
  'ota_releases', 'ota_active', 'ota_activations', 'ota_reports',
  'audits', 'telemetry_messages', 'device_latest',
];
const usage = 'Usage: node --import tsx apps/monitor-server/scripts/migrate-sqlite-to-postgres.mjs <snapshot> <path-to-owner-url-file>';

// Keep driver errors out of the CLI output. They can contain database URLs,
// connection metadata, or the contents of an offending row.
class ImportError extends Error {}

function quoteIdentifier(name) {
  return '"' + name.replaceAll('"', '""') + '"';
}

function schemaObjects(database) {
  return database.prepare(`
    SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE substr(name, 1, 7) <> 'sqlite_'
    ORDER BY type, name, tbl_name
  `).raw().all().map(([type, name, table, sql]) => [
    type, name, table, sql.trim().replace(/\s+/g, ' '),
  ]);
}

function verifySource(source) {
  if (source.pragma('user_version', { simple: true }) !== schemaVersion) {
    throw new ImportError(`SQLite snapshot must use schema version ${schemaVersion}`);
  }
  const integrity = source.pragma('integrity_check');
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
    throw new ImportError('SQLite snapshot failed integrity_check');
  }
  if (source.prepare('PRAGMA foreign_key_check').get()) {
    throw new ImportError('SQLite snapshot failed foreign_key_check');
  }
  const reference = new Database(':memory:');
  try {
    // The full migration chain produces the trusted DDL shape (v3 rebuilds
    // ota_reports with the per-device primary key), so a v3 snapshot's
    // objects must match it exactly.
    reference.exec(SCHEMA_V1 + SCHEMA_V2 + SCHEMA_V3);
    if (JSON.stringify(schemaObjects(source)) !== JSON.stringify(schemaObjects(reference))) {
      throw new ImportError('SQLite snapshot DDL does not match the supported schema');
    }
    return importOrder.map((name) => {
      // Derive column order, types and primary-key order from the trusted DDL.
      const columns = reference.prepare('SELECT * FROM pragma_table_info(?) ORDER BY cid').all(name)
        .map(({ name, type, pk }) => ({ name, sql: quoteIdentifier(name), integer: type === 'INTEGER', pk }));
      return { name, sql: quoteIdentifier(name), columns };
    });
  } finally {
    reference.close();
  }
}

function sourceTextDecoder(source) {
  const encoding = source.pragma('encoding', { simple: true }).toLowerCase();
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  if (encoding !== 'utf-8') {
    // SQLite BINARY uses its native encoding. Use UTF-8 bytes for ordering
    // UTF-16 snapshots so the primary-key order matches PostgreSQL's C collation.
    source.function('revc_utf8_bytes', { deterministic: true }, (bytes) => (
      bytes === null ? null : Buffer.from(decoder.decode(bytes), 'utf8')
    ));
  }
  return { decoder, nativeUtf8: encoding === 'utf-8' };
}

function auditIdentity(source) {
  const sequence = source.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audits'")
    .safeIntegers().pluck().all();
  if (sequence.length > 1 || sequence.some((seq) => typeof seq !== 'bigint' || seq < 0n)) {
    throw new ImportError('SQLite snapshot has an invalid audits sequence');
  }
  const maxId = source.prepare('SELECT MAX(id) FROM audits').safeIntegers().pluck().get();
  const lastIssued = [maxId ?? 0n, sequence[0] ?? 0n].reduce((max, id) => id > max ? id : max, 0n);
  const exhausted = lastIssued === maxInt64;
  return { restartAt: exhausted ? maxInt64 : lastIssued + 1n, exhausted };
}

function keyOrder(table, expression) {
  return table.columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk)
    .map(expression).join(', ');
}

function sqliteRows(source, table, { decoder, nativeUtf8 }) {
  const columns = table.columns.map((column) => column.integer ? column.sql :
    // Decode the bytes ourselves so invalid source text cannot become U+FFFD.
    `CASE WHEN typeof(${column.sql}) IN ('text', 'null') THEN CAST(${column.sql} AS BLOB) ELSE 0 END`);
  const order = keyOrder(table, ({ sql, integer }) => {
    if (integer) return sql;
    if (nativeUtf8) return `${sql} COLLATE BINARY`;
    return `revc_utf8_bytes(CAST(${sql} AS BLOB))`;
  });
  const statement = source.prepare(`SELECT ${columns.join(', ')} FROM ${table.sql} ORDER BY ${order}`);
  return canonicalRows(statement.safeIntegers().raw().iterate(), table, decoder);
}

function* canonicalRows(rows, table, decoder) {
  for (const row of rows) {
    yield row.map((value, index) => {
      const column = table.columns[index];
      if (value === null) return null;
      if (column.integer) {
        if (typeof value === 'bigint') return value.toString();
        if (!decoder && typeof value === 'string' && /^(?:0|-?[1-9]\d*)$/.test(value)) return value;
      } else if (decoder && Buffer.isBuffer(value)) {
        let text;
        try { text = decoder.decode(value); } catch {
          throw new ImportError(`Invalid SQLite text encoding in ${table.name}.${column.name}`);
        }
        if (text.includes('\0')) {
          throw new ImportError(`SQLite text contains a NUL in ${table.name}.${column.name}`);
        }
        return text;
      } else if (!decoder && typeof value === 'string') {
        return value;
      }
      throw new ImportError(`Unexpected value type in ${table.name}.${column.name}`);
    });
  }
}

function digestRows() {
  const hash = createHash('sha256');
  let rows = 0n;
  return {
    add(row) {
      // Fixed column order, canonical decimal integers, lossless text and real
      // nulls. JSON escapes newlines, so each row ends at exactly one LF.
      hash.update(JSON.stringify(row) + '\n');
      rows++;
    },
    finish() { return { count: rows.toString(), sha256: hash.digest('hex') }; },
  };
}

async function insertBatch(client, table, rows) {
  const fields = table.columns.map((column) => column.sql).join(', ');
  const chunk = rows.map((_, row) => '(' + table.columns.map((column, index) =>
    `$${row * table.columns.length + index + 1}`).join(', ') + ')');
  await client.query(`INSERT INTO ${table.sql} (${fields}) VALUES ${chunk.join(', ')}`, rows.flat());
}

async function copyTable(source, client, table, sourceText) {
  const digest = digestRows();
  let batch = [];
  for (const row of sqliteRows(source, table, sourceText)) {
    digest.add(row);
    batch.push(row);
    if (batch.length === batchSize) {
      await insertBatch(client, table, batch);
      batch = [];
    }
  }
  if (batch.length > 0) await insertBatch(client, table, batch);
  return digest.finish();
}

async function verifyTable(client, table, expected) {
  // Read bigint as text so the runtime's safe-number parser is never involved.
  const fields = table.columns.map((column) => column.integer ? `${column.sql}::text` : column.sql);
  // Qualify key references to sort audits.id as bigint despite the select cast.
  const order = keyOrder(table, (column) => `source_row.${column.sql}`);
  await client.query(`DECLARE revc_verify NO SCROLL CURSOR FOR
    SELECT ${fields.join(', ')} FROM ${table.sql} AS source_row ORDER BY ${order}`);
  const digest = digestRows();
  for (;;) {
    const { rows } = await client.query({ text: `FETCH FORWARD ${batchSize} FROM revc_verify`, rowMode: 'array' });
    for (const row of canonicalRows(rows, table)) digest.add(row);
    if (rows.length < batchSize) break;
  }
  await client.query('CLOSE revc_verify');
  const actual = digest.finish();
  if (actual.count !== expected.count || actual.sha256 !== expected.sha256) {
    throw new ImportError(`PostgreSQL row reconciliation failed for ${table.name}`);
  }
}

async function requireEmptyTarget(client) {
  const { rows: [settings] } = await client.query("SELECT current_setting('server_encoding') AS encoding");
  if (settings.encoding !== 'UTF8') throw new ImportError('PostgreSQL target must use UTF8 encoding');
  const { rows } = await client.query(`
    SELECT 1 FROM pg_namespace
    WHERE nspname NOT IN ('information_schema', 'public') AND left(nspname, 3) <> 'pg_'
    UNION ALL SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace
    UNION ALL SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace
    UNION ALL SELECT 1 FROM pg_type WHERE typnamespace = 'public'::regnamespace
    UNION ALL SELECT 1 FROM pg_event_trigger
    LIMIT 1
  `);
  if (rows.length > 0) throw new ImportError('PostgreSQL target must be a fresh, empty database');
}

async function alignAuditIdentity(client, { restartAt, exhausted }) {
  await client.query(`ALTER TABLE audits ALTER COLUMN id RESTART WITH ${restartAt}`);
  // SQLite AUTOINCREMENT fails once INT64_MAX has been issued. Consume that
  // value on the newly created sequence to preserve exhaustion if necessary.
  if (exhausted) await client.query("SELECT nextval('public.audits_id_seq')::text");
  const { rows: [state] } = await client.query('SELECT last_value::text, is_called FROM public.audits_id_seq');
  if (state.last_value !== restartAt.toString() || state.is_called !== exhausted) {
    throw new ImportError('PostgreSQL audit identity reconciliation failed');
  }
}

async function migrate(snapshotPath, urlFilePath) {
  let source;
  let pool;
  let client;
  let inTransaction = false;
  let stage = 'open the SQLite snapshot read-only';
  try {
    source = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    source.exec('BEGIN'); // Pin one SQLite read snapshot for checks and all table streams.
    stage = 'verify the SQLite snapshot';
    const tables = verifySource(source);
    const sourceText = sourceTextDecoder(source);
    const identity = auditIdentity(source);
    stage = 'read the PostgreSQL owner URL file';
    pool = createPostgresPool(readFileSync(urlFilePath, 'utf8').trim());
    stage = 'connect to PostgreSQL';
    client = await pool.connect();
    stage = 'lock and verify the PostgreSQL target';
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    inTransaction = true;
    await client.query('SELECT pg_advisory_xact_lock(1357917412,1)');
    await client.query('SET LOCAL search_path TO public');
    await client.query('SET LOCAL client_encoding TO UTF8');
    await requireEmptyTarget(client);
    stage = 'apply PostgreSQL schema migrations';
    for (const migration of migrations) await client.query(migration);
    const digests = {};
    for (const table of tables) {
      stage = `copy ${table.name}`;
      digests[table.name] = await copyTable(source, client, table, sourceText);
    }
    stage = 'align the PostgreSQL audit identity';
    await alignAuditIdentity(client, identity);
    for (const table of tables) {
      stage = `reconcile ${table.name}`;
      await verifyTable(client, table, digests[table.name]);
    }
    stage = 'verify the PostgreSQL schema version';
    const { rows } = await client.query('SELECT version FROM revc_schema_version WHERE singleton = 1');
    if (rows.length !== 1 || rows[0].version !== schemaVersion) {
      throw new ImportError('PostgreSQL schema version reconciliation failed');
    }
    stage = 'commit the checked PostgreSQL import';
    await client.query('COMMIT');
    inTransaction = false;
    return { schemaVersion, tables: digests, nextAuditId: identity.exhausted ? null : identity.restartAt.toString() };
  } catch (error) {
    if (inTransaction) {
      try { await client.query('ROLLBACK'); } catch {
        // Closing the connection drops an uncommitted server transaction.
      }
    }
    if (error instanceof ImportError) throw error;
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code) ? ` (${error.code})` : '';
    throw new ImportError(`Could not ${stage}${code}`);
  } finally {
    client?.release(true);
    try { await pool?.end(); } finally { source?.close(); }
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
  console.log(usage);
} else if (args.length !== 2) {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(await migrate(...args), null, 2));
  } catch (error) {
    console.error(error instanceof ImportError ? error.message : 'PostgreSQL importer failed');
    process.exitCode = 1;
  }
}
