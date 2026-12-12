import { z } from 'zod';
import { deriveKeys, type Keys } from './crypto.ts';
import type { Db } from './db.ts';

const optional = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

const schema = z.object({
  PUBLIC_URL: z
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .refine((u) => u.startsWith('https://') || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(u), {
      message: 'PUBLIC_URL must use https (http is allowed only for localhost)',
    }),
  MASTER_KEY: z.string().min(40, 'MASTER_KEY is missing: run `npm run cli -- setup`'),
  ADMIN_PASSWORD_HASH: z.string().min(40, 'ADMIN_PASSWORD_HASH is missing: run `npm run cli -- setup`'),
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  SLACK_CLIENT_ID: optional,
  SLACK_CLIENT_SECRET: optional,
  /** Extra OAuth redirect URIs that Claude-side clients may register, comma-separated. */
  EXTRA_REDIRECT_URIS: optional,
});

export type Config = z.infer<typeof schema>;

export function parseConfig(source: Record<string, unknown>): Config {
  const r = schema.safeParse(source);
  if (!r.success) {
    throw new Error(
      `Invalid configuration:\n${r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`,
    );
  }
  return r.data;
}

/** Everything a request handler needs. Built once per runtime start. */
export interface Env {
  db: Db;
  keys: Keys;
  config: Config;
  fetch: typeof fetch;
  /** Whether a host name leads only to public addresses. Set on Node, which can reach private networks; a Worker cannot. */
  isPublicHost?(host: string): Promise<boolean>;
}

export async function makeEnv(
  source: Record<string, unknown>,
  db: Db,
  f: typeof fetch = fetch,
): Promise<Env> {
  const config = parseConfig(source);
  // Calling fetch as a method of another object throws "Illegal invocation" on Workers, so wrap it.
  return { db, config, keys: await deriveKeys(config.MASTER_KEY), fetch: (input, init) => f(input, init) };
}
