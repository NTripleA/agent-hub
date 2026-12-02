import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { PACKAGE_DIR } from './config.js';

export type Db = Database.Database;

/** Current time as ISO-8601 UTC; injectable clocks pass their own. */
export type Clock = () => number;
export const iso = (ms: number): string => new Date(ms).toISOString();

/** Time-ordered id (UUIDv7 layout), so ids sort by creation. */
export function newId(now: number = Date.now()): string {
  const random = randomUUID().replace(/-/g, '');
  const time = now.toString(16).padStart(12, '0').slice(-12);
  const hex = `${time}7${random.slice(13, 16)}${((parseInt(random[16] ?? '8', 16) & 0x3) | 0x8).toString(16)}${random.slice(17, 32)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Opens (creating if needed) the hub database and applies pending migrations,
 * each in its own transaction. `:memory:` is accepted for tests.
 */
export function openDb(dbPath: string, migrationsDir = path.join(PACKAGE_DIR, 'migrations')): Db {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new Database(dbPath);
  if (dbPath !== ':memory:') {
    fs.chmodSync(dbPath, 0o600);
    db.pragma('journal_mode = WAL');
  }
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');

  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((row) => (row as { version: number }).version));
  const files = fs.readdirSync(migrationsDir).filter((file) => /^\d+_.*\.sql$/.test(file)).sort();
  for (const file of files) {
    const version = Number(file.split('_')[0]);
    if (applied.has(version)) {
      continue;
    }
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(version, new Date().toISOString());
    })();
  }
  return db;
}

/** Reads one setting, or `fallback` when it was never set. */
export function getSetting<T>(db: Db, key: string, fallback: T): T {
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as { value_json: string } | undefined;
  return row ? (JSON.parse(row.value_json) as T) : fallback;
}

export function setSetting(db: Db, key: string, value: unknown, now: number = Date.now()): void {
  db.prepare(`INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
    .run(key, JSON.stringify(value), iso(now));
}
