// Cloudflare Workers entry: D1 for storage, Worker secrets for configuration.
import { createApp } from '../app.ts';
import { type Env, makeEnv } from '../config.ts';
import type { Db } from '../db.ts';

interface Bindings {
  DB: D1Database;
  [key: string]: unknown;
}

function d1(db: D1Database): Db {
  return {
    async all<T>(sql: string, ...params: (string | number | null)[]) {
      return (
        await db
          .prepare(sql)
          .bind(...params)
          .all<T>()
      ).results;
    },
    async run(sql: string, ...params: (string | number | null)[]) {
      return (
        await db
          .prepare(sql)
          .bind(...params)
          .run()
      ).meta.changes;
    },
  };
}

let env: Promise<Env> | undefined;

const app = createApp((c) => {
  const bindings = (c as { env: Bindings }).env;
  env ??= makeEnv(bindings, d1(bindings.DB)).catch((e) => {
    env = undefined;
    throw e;
  });
  return env;
});

export default app;
