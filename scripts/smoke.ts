// Runs Claude's whole sign-in and a few MCP calls against a running Switchboard.
// Usage: node scripts/smoke.ts [base-url]   (reads ADMIN_PASSWORD from .env)
process.loadEnvFile('.env');
const BASE = process.argv[2] ?? process.env.PUBLIC_URL ?? '';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
const post = (path: string, data: Record<string, string>, cookie = '') =>
  fetch(BASE + path, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams(data),
  });

const client = await (
  await fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Smoke test', redirect_uris: [CALLBACK] }),
  })
).json();
const login = await post('/admin/login', { password: process.env.SMOKE_PASSWORD ?? process.env.ADMIN_PASSWORD ?? '', return_to: '/admin' });
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
if (!cookie) throw new Error(`login failed: ${login.status}`);
const params = {
  response_type: 'code',
  client_id: client.client_id,
  redirect_uri: CALLBACK,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: 's1',
  resource: `${BASE}/mcp`,
};
const page = await (await fetch(`${BASE}/authorize?${new URLSearchParams(params)}`, { headers: { Cookie: cookie } })).text();
const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? '';
const allow = await post('/authorize', { ...params, csrf, decision: 'allow' }, cookie);
const code = new URL(allow.headers.get('location') ?? '').searchParams.get('code') ?? '';
const tokens = await (
  await post('/token', { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier })
).json();
if (!tokens.access_token) throw new Error(`token exchange failed: ${JSON.stringify(tokens)}`);

let id = 0;
const rpc = async (method: string, params?: unknown) => {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  return r.json();
};
const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
console.info('initialize →', init.result?.serverInfo?.name, init.result?.protocolVersion);
const tools = await rpc('tools/list');
console.info('tools →', tools.result?.tools?.map((t: { name: string }) => t.name).join(', '));
for (const call of JSON.parse(process.env.SMOKE_CALLS ?? '[["list_accounts",{}]]') as [string, object][]) {
  const r = await rpc('tools/call', { name: call[0], arguments: call[1] });
  const parts = (r.result?.content ?? []) as { type: string; text?: string; data?: string; mimeType?: string }[];
  const shown = parts.map((p) => (p.type === 'image' ? `[image ${p.mimeType}, ${p.data?.length} base64 chars]` : p.text));
  console.info(`${call[0]} →`, (r.result?.isError ? 'ERROR ' : '') + shown.join(' ').slice(0, Number(process.env.SMOKE_MAX ?? 1500)));
}
const refreshed = await (
  await post('/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id })
).json();
console.info('refresh →', refreshed.access_token ? 'ok' : JSON.stringify(refreshed));
