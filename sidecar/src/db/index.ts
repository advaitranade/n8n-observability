import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import pg from 'pg';
import { SqlStore, type Driver, type Store } from './store.js';

export type { Store } from './store.js';

export function sqliteDriver(file: string): Driver {
  const memory = file === ':memory:';
  if (!memory) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  return {
    dialect: 'sqlite',
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const stmt = db.prepare(sql);
      if (stmt.reader) {
        return stmt.all(...params) as T[];
      }
      stmt.run(...params);
      return [];
    },
    async exec(sql: string) {
      db.exec(sql);
    },
    async backup(label: string) {
      if (memory) {
        return null;
      }
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
      const dest = `${path.resolve(file)}.bak-${label}-${stamp}`;
      await db.backup(dest);
      return dest;
    },
    async close() {
      db.close();
    },
  };
}

/** Converts `?` placeholders to Postgres `$1, $2, ...`. Our SQL never contains a literal `?`. */
export function toPgPlaceholders(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

export function postgresDriver(connectionString: string): Driver {
  const pool = new pg.Pool({ connectionString, max: 10 });
  return {
    dialect: 'postgres',
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const res = await pool.query(toPgPlaceholders(sql), params);
      return res.rows as T[];
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async close() {
      await pool.end();
    },
  };
}

export async function createStore(opts: {
  databaseUrl?: string;
  sqlitePath: string;
  correlationIdPaths?: string[][];
  maskFields?: string[];
  /** Alerts are queued only when a webhook is set. */
  alertWebhookUrl?: string;
  alertDelayMs?: number;
}): Promise<Store> {
  const driver = opts.databaseUrl ? postgresDriver(opts.databaseUrl) : sqliteDriver(opts.sqlitePath);
  const store = new SqlStore(driver, {
    correlationPaths: opts.correlationIdPaths,
    maskFields: opts.maskFields,
    alertDelayMs: opts.alertWebhookUrl ? (opts.alertDelayMs ?? 60_000) : undefined,
  });
  await store.init();
  return store;
}
