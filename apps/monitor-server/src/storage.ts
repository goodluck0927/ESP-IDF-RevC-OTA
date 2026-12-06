import { Pool, types, type PoolClient } from 'pg';
import { SCHEMA_VERSION, type OtaDatabase } from './db.ts';

export type StorageValue = string | number | null;

export interface StorageReader {
  get<T = unknown>(sql: string, ...params: StorageValue[]): Promise<T | undefined>;
  all<T = unknown>(sql: string, ...params: StorageValue[]): Promise<T[]>;
  run(sql: string, ...params: StorageValue[]): Promise<void>;
}

export interface Storage extends StorageReader {
  write<T>(work: (tx: StorageReader) => Promise<T>): Promise<T>;
  // Exposes the actual SQLite connection state to existing embedders.
  readonly open: boolean;
  close(): Promise<void>;
}

export function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === '23505' || code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

const sqliteStores = new WeakMap<OtaDatabase, Storage>();

/**
 * L-S5 (documented tradeoff, deliberate non-refactor): better-sqlite3 is a
 * synchronous driver, so every get/all/run below blocks the event loop for
 * the duration of one prepared statement. This is the accepted operating
 * point for this single-process OTA authority: all statements are
 * primary-key or indexed lookups over small row counts, writes are
 * serialized through the `enqueue` queue so at most ONE statement runs at a
 * time (no pile-up of concurrent blocking calls), and write transactions
 * are short (BEGIN IMMEDIATE around a handful of statements). Replacing
 * this with a worker-thread or async driver would be a structural change
 * with no security payoff and is intentionally out of scope; if a future
 * workload makes event-loop stalls observable, revisit here.
 */
function sqliteStorage(db: OtaDatabase): Storage {
  let queue: Promise<void> = Promise.resolve();
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }
  const connection: StorageReader = {
    async get<T>(sql: string, ...params: StorageValue[]) {
      return db.prepare(sql).get(...params) as T | undefined;
    },
    async all<T>(sql: string, ...params: StorageValue[]) {
      return db.prepare(sql).all(...params) as T[];
    },
    async run(sql, ...params) {
      db.prepare(sql).run(...params);
    },
  };
  return {
    get<T>(sql: string, ...params: StorageValue[]) {
      return enqueue(() => connection.get<T>(sql, ...params));
    },
    all<T>(sql: string, ...params: StorageValue[]) {
      return enqueue(() => connection.all<T>(sql, ...params));
    },
    run(sql, ...params) {
      return enqueue(() => connection.run(sql, ...params));
    },
    write(work) {
      return enqueue(async () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = await work(connection);
          db.exec('COMMIT');
          return result;
        } catch (error) {
          if (db.inTransaction) db.exec('ROLLBACK');
          throw error;
        }
      });
    },
    get open() { return db.open; },
    close() { return enqueue(async () => { if (db.open) db.close(); }); },
  };
}

export function asStorage(db: Storage | OtaDatabase): Storage {
  if ('write' in db) return db;
  let storage = sqliteStores.get(db);
  if (!storage) {
    storage = sqliteStorage(db);
    sqliteStores.set(db, storage);
  }
  return storage;
}

const INT8_OID = 20;
function parseSafeInteger(value: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new RangeError('PostgreSQL integer exceeds the JavaScript safe range');
  return result;
}

export function createPostgresPool(connectionString: string): Pool {
  const url = new URL(connectionString);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('A PostgreSQL connection URL is required');
  }
  if (url.search || url.hash) throw new Error('PostgreSQL connection URL parameters are unsupported');
  if (url.hostname === '' || url.pathname.length < 2) throw new Error('PostgreSQL host and database are required');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return new Pool({
    connectionString,
    ssl: loopback ? false : { rejectUnauthorized: true },
    max: 4,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 15_000,
    types: {
      getTypeParser(oid: number, format?: 'text' | 'binary') {
        return oid === INT8_OID && format !== 'binary' ? parseSafeInteger : types.getTypeParser(oid, format);
      },
    },
  });
}

function postgresConnection(client: Pool | PoolClient): StorageReader {
  async function query(sql: string, params: StorageValue[]) {
    // These are static service statements. Every question mark is a bind parameter.
    let index = 0;
    const translated = sql.replace(/\?/g, () => `$${++index}`);
    if (index !== params.length) throw new Error('SQL parameter count mismatch');
    const result = await client.query(translated, params);
    return result.rows as unknown[];
  }
  return {
    async get<T>(sql: string, ...params: StorageValue[]) {
      return (await query(sql, params))[0] as T | undefined;
    },
    async all<T>(sql: string, ...params: StorageValue[]) {
      return await query(sql, params) as T[];
    },
    async run(sql, ...params) { await query(sql, params); },
  };
}

export async function openPostgres(connectionString: string): Promise<Storage> {
  const pool = createPostgresPool(connectionString);
  // The next health check or request reports a lost connection. An idle socket
  // dropping must not crash the process before the pool can reconnect.
  pool.on('error', (error) => { console.warn('PostgreSQL idle connection closed:', (error as Error & { code?: string }).code ?? error.name); });
  const connection = postgresConnection(pool);
  try {
    const schema = await connection.get<{ version: number }>('SELECT version FROM revc_schema_version WHERE singleton = 1');
    if (schema?.version !== SCHEMA_VERSION) throw new Error('Unsupported or uninitialized PostgreSQL schema');
  } catch (error) {
    await pool.end();
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    ...connection,
    async write(work) {
      const client = await pool.connect();
      let releaseError: Error | undefined;
      try {
        await client.query('BEGIN');
        // A single writer matches SQLite BEGIN IMMEDIATE, including the first insert
        // for OTA targets and source/boot/sequence keys that do not yet exist.
        await client.query('SELECT pg_advisory_xact_lock(1357917412, 1)');
        const result = await work(postgresConnection(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) {
          releaseError = rollbackError instanceof Error ? rollbackError : new Error('PostgreSQL rollback failed');
        }
        throw error;
      } finally {
        client.release(releaseError);
      }
    },
    get open() { return closing === undefined; },
    close() { return closing ??= pool.end(); },
  };
}
