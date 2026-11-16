// Node.js entry: a SQLite file for storage, .env for configuration.
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from '../app.ts';
import { makeEnv } from '../config.ts';
import type { Db } from '../db.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Opens a SQLite file and applies any migrations it hasn't had yet. */
export function openSqlite(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const done = new Set(
    db
      .prepare('SELECT name FROM _migrations')
      .all()
      .map((r) => String(r.name)),
  );
  const dir = join(root, 'migrations');
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    if (done.has(file)) continue;
    db.exec('BEGIN');
    db.exec(readFileSync(join(dir, file), 'utf8'));
    db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(file, Date.now());
    db.exec('COMMIT');
  }
  return {
    async all<T>(sql: string, ...params: (string | number | null)[]) {
      return db.prepare(sql).all(...params) as T[];
    },
    async run(sql: string, ...params: (string | number | null)[]) {
      return Number(db.prepare(sql).run(...params).changes);
    },
  };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.loadEnvFile(join(root, '.env'));
  } catch {
    // No .env: configuration comes from the real environment.
  }
  const env = await makeEnv(
    process.env,
    openSqlite(process.env.DATABASE_PATH ?? join(root, 'data', 'switchboard.sqlite')),
  );
  const port = Number(process.env.PORT ?? 8787);
  serve({ fetch: createApp(async () => env).fetch, port, hostname: '127.0.0.1' }, () => {
    console.info(`Switchboard listening on http://localhost:${port} (public URL ${env.config.PUBLIC_URL})`);
  });
}
