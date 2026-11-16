// A real app on an in-memory SQLite database, with a scripted fetch standing in for provider APIs.
import { createApp } from '../src/app.ts';
import { type Env, makeEnv } from '../src/config.ts';
import { b64url, sha256 } from '../src/crypto.ts';
import { openSqlite } from '../src/runtime/node.ts';

export const PASSWORD = 'test-admin-password';
export const BASE = 'https://sb.example.com';

export type Route = (req: Request) => Response | undefined | Promise<Response | undefined>;

export async function setup(routes: Route[] = []) {
  const calls: Request[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push(req.clone());
    for (const r of routes) {
      const res = await r(req.clone());
      if (res) return res;
    }
    throw new Error(`Unexpected request: ${req.method} ${req.url}`);
  }) as typeof fetch;
  const env: Env = await makeEnv(
    {
      PUBLIC_URL: BASE,
      MASTER_KEY: b64url(crypto.getRandomValues(new Uint8Array(32))),
      ADMIN_PASSWORD_HASH: await sha256(PASSWORD),
      GOOGLE_CLIENT_ID: 'gid',
      GOOGLE_CLIENT_SECRET: 'gsecret',
      SLACK_CLIENT_ID: 'sid',
      SLACK_CLIENT_SECRET: 'ssecret',
    },
    openSqlite(':memory:'),
    fakeFetch,
  );
  const app = createApp(async () => env);
  const request = (path: string, init?: RequestInit) => app.request(`${BASE}${path}`, init);
  return { env, app, request, calls };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

export const form = (data: Record<string, string>) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
});

/** Signs in to the admin UI and returns the session cookie header. */
export async function login(request: Awaited<ReturnType<typeof setup>>['request']): Promise<string> {
  const res = await request('/admin/login', form({ password: PASSWORD, return_to: '/admin' }));
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('login failed');
  return cookie;
}

export const csrfFrom = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
