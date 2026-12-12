// Node.js entry: a SQLite file for storage, .env for configuration.
import { lookup } from 'node:dns/promises';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { BlockList } from 'node:net';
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

const PRIVATE_V4 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  PRIVATE_V4.addSubnet(net, bits);
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');

/** Whether every address a host name leads to is public, so a link cannot reach this computer or its network. */
export async function isPublicHost(host: string): Promise<boolean> {
  const found = await lookup(host, { all: true }).catch(() => []);
  return (
    found.length > 0 &&
    found.every((a) => (a.family === 4 ? !PRIVATE_V4.check(a.address) : PUBLIC_V6.check(a.address, 'ipv6')))
  );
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
  env.isPublicHost = isPublicHost;
  const port = Number(process.env.PORT ?? 8787);
  serve({ fetch: createApp(async () => env).fetch, port, hostname: '127.0.0.1' }, () => {
    console.info(`Switchboard listening on http://localhost:${port} (public URL ${env.config.PUBLIC_URL})`);
  });
}
