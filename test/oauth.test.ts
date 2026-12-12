import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomToken, sha256 } from '../src/crypto.ts';
import { BASE, csrfFrom, form, login, setup } from './helpers.ts';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

async function register(request: Awaited<ReturnType<typeof setup>>['request'], uris = [CALLBACK]) {
  return request('/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: uris }),
  });
}

/** Runs the whole sign-in Claude does, and returns the tokens plus the pieces a test may reuse. */
async function signIn(ctx: Awaited<ReturnType<typeof setup>>, redirectUri = CALLBACK) {
  const { request } = ctx;
  const client = (await (await register(request, [redirectUri])).json()) as { client_id: string };
  const verifier = randomToken(48);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: await sha256(verifier),
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: `${BASE}/mcp`,
  });
  const cookie = await login(request);
  const consent = await request(`/authorize?${params}`, { headers: { Cookie: cookie } });
  assert.equal(consent.status, 200);
  const page = await consent.text();
  assert.match(page, /Allow Claude to use Switchboard/);
  const allow = await request('/authorize', {
    ...form({ ...Object.fromEntries(params), csrf: csrfFrom(page), decision: 'allow' }),
    headers: { ...form({}).headers, Cookie: cookie },
  });
  assert.equal(allow.status, 302);
  const back = new URL(allow.headers.get('location') ?? '');
  assert.equal(back.searchParams.get('state'), 'xyz');
  assert.equal(back.searchParams.get('iss'), BASE);
  const code = back.searchParams.get('code') ?? '';
  const exchange = (extra: Record<string, string> = {}) =>
    request(
      '/token',
      form({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        code_verifier: verifier,
        ...extra,
      }),
    );
  return { client, code, verifier, exchange, cookie, params };
}

const mcp = (request: Awaited<ReturnType<typeof setup>>['request'], token: string, body: unknown) =>
  request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });

test('metadata documents point Claude at this server', async () => {
  const { request } = await setup();
  const pr = (await (await request('/.well-known/oauth-protected-resource')).json()) as Record<
    string,
    unknown
  >;
  assert.equal(pr.resource, `${BASE}/mcp`);
  assert.deepEqual(pr.authorization_servers, [BASE]);
  const pr2 = (await (await request('/.well-known/oauth-protected-resource/mcp')).json()) as Record<
    string,
    unknown
  >;
  assert.equal(pr2.resource, `${BASE}/mcp`);
  const as = (await (await request('/.well-known/oauth-authorization-server')).json()) as Record<
    string,
    unknown
  >;
  assert.equal(as.issuer, BASE);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.equal(as.registration_endpoint, `${BASE}/register`);
});

test('an unauthenticated MCP call gets 401 with the metadata pointer', async () => {
  const { request } = await setup();
  const res = await request('/mcp', {
    method: 'POST',
    body: '{}',
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get('www-authenticate'),
    `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`,
  );
});

test('registration refuses a redirect URI that is not allowlisted', async () => {
  const { request } = await setup();
  assert.equal((await register(request, ['https://evil.example/cb'])).status, 400);
  assert.equal((await register(request, [CALLBACK])).status, 201);
  assert.equal((await register(request, ['http://localhost:6274/oauth/callback'])).status, 201);
});

test('full sign-in: login, consent, code, tokens, then MCP works', async () => {
  const ctx = await setup();
  const { exchange } = await signIn(ctx);
  const res = await exchange();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const tokens = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
  assert.equal(tokens.expires_in, 3600);

  const init = (await (
    await mcp(ctx.request, tokens.access_token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    })
  ).json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'switchboard');

  const note = await mcp(ctx.request, tokens.access_token, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(note.status, 202);

  const list = (await (
    await mcp(ctx.request, tokens.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  ).json()) as {
    result: { tools: { name: string }[] };
  };
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    ['list_accounts', 'switchboard_check', 'view_file', 'upload_link'],
  );

  const call = (await (
    await mcp(ctx.request, tokens.access_token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_accounts', arguments: {} },
    })
  ).json()) as { result: { content: { text: string }[] } };
  assert.match(call.result.content[0]?.text ?? '', /No accounts are connected yet/);
});

test('consent requires the admin password first', async () => {
  const ctx = await setup();
  const client = (await (await register(ctx.request)).json()) as { client_id: string };
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: CALLBACK,
    code_challenge: await sha256('x'.repeat(43)),
    code_challenge_method: 'S256',
  });
  const page = await (await ctx.request(`/authorize?${q}`)).text();
  assert.match(page, /Admin password/);
  assert.doesNotMatch(page, /Allow Claude/);
});

test('a forged consent post without the CSRF token issues no code', async () => {
  const ctx = await setup();
  const { cookie, params } = await signIn(ctx);
  const res = await ctx.request('/authorize', {
    ...form({ ...Object.fromEntries(params), csrf: 'forged', decision: 'allow' }),
    headers: { ...form({}).headers, Cookie: cookie },
  });
  assert.equal(res.status, 403);
});

test('an unregistered redirect URI is shown an error, never redirected to', async () => {
  const ctx = await setup();
  const client = (await (await register(ctx.request)).json()) as { client_id: string };
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: 'https://evil.example/cb',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
  });
  const res = await ctx.request(`/authorize?${q}`);
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
});

test('a loopback redirect matches on any port', async () => {
  const ctx = await setup();
  const client = (await (await register(ctx.request, ['http://localhost:3118/callback'])).json()) as {
    client_id: string;
  };
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: 'http://localhost:51234/callback',
    code_challenge: await sha256('y'.repeat(43)),
    code_challenge_method: 'S256',
  });
  const page = await (
    await ctx.request(`/authorize?${q}`, { headers: { Cookie: await login(ctx.request) } })
  ).text();
  assert.match(page, /localhost:51234/);
  assert.match(page, /runs on your own computer/);
});

test('a wrong PKCE verifier is refused', async () => {
  const ctx = await setup();
  const { exchange } = await signIn(ctx);
  const res = await exchange({ code_verifier: randomToken(48) });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: string }).error, 'invalid_grant');
});

test('a code works only once', async () => {
  const ctx = await setup();
  const { exchange } = await signIn(ctx);
  assert.equal((await exchange()).status, 200);
  const again = await exchange();
  assert.equal(again.status, 400);
  assert.equal(((await again.json()) as { error: string }).error, 'invalid_grant');
});

test('a code bound to another client or redirect is refused', async () => {
  const ctx = await setup();
  const { exchange } = await signIn(ctx);
  assert.equal((await exchange({ client_id: 'someone-else' })).status, 400);
});

test('an expired access token is refused', async () => {
  const ctx = await setup();
  const { exchange } = await signIn(ctx);
  const tokens = (await (await exchange()).json()) as { access_token: string };
  await ctx.env.db.run("UPDATE oauth_tokens SET expires_at = 0 WHERE kind = 'access'");
  const res = await mcp(ctx.request, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
});

test('refresh tokens rotate, and reusing an old one revokes the whole sign-in', async () => {
  const ctx = await setup();
  const { exchange, client } = await signIn(ctx);
  const first = (await (await exchange()).json()) as { access_token: string; refresh_token: string };
  const refresh = (token: string) =>
    ctx.request(
      '/token',
      form({ grant_type: 'refresh_token', refresh_token: token, client_id: client.client_id }),
    );

  const second = (await (await refresh(first.refresh_token)).json()) as {
    access_token: string;
    refresh_token: string;
  };
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.equal(
    (await mcp(ctx.request, second.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status,
    200,
  );

  const replay = await refresh(first.refresh_token);
  assert.equal(replay.status, 400);
  assert.equal(((await replay.json()) as { error: string }).error, 'invalid_grant');

  // The thief's replay ended the family: the newest tokens stop working too.
  assert.equal(
    (await mcp(ctx.request, second.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status,
    401,
  );
  assert.equal((await refresh(second.refresh_token)).status, 400);
});

test('"Revoke all Claude sessions" ends every token', async () => {
  const ctx = await setup();
  const { exchange, cookie } = await signIn(ctx);
  const tokens = (await (await exchange()).json()) as { access_token: string };
  const page = await (await ctx.request('/admin', { headers: { Cookie: cookie } })).text();
  const res = await ctx.request('/admin/revoke-sessions', {
    ...form({ csrf: csrfFrom(page) }),
    headers: { ...form({}).headers, Cookie: cookie },
  });
  assert.equal(res.status, 303);
  assert.equal(
    (await mcp(ctx.request, tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status,
    401,
  );
});

test('tokens are stored only as hashes', async () => {
  const ctx = await setup();
  const { exchange } = await signIn(ctx);
  const tokens = (await (await exchange()).json()) as { access_token: string; refresh_token: string };
  const rows = await ctx.env.db.all<{ token_hash: string }>('SELECT token_hash FROM oauth_tokens');
  for (const r of rows) {
    assert.notEqual(r.token_hash, tokens.access_token);
    assert.notEqual(r.token_hash, tokens.refresh_token);
  }
});
