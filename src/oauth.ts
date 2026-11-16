// Switchboard's OAuth 2.1 authorization server, which Claude signs in to.
// Follows RFC 6749, 7636 (PKCE), 7591 (registration), 8414 and 9728 (metadata), and Claude's connector
// docs: https://claude.com/docs/connectors/building/authentication
import type { Context, Hono } from 'hono';
import type { AppEnv } from './app.ts';
import { randomToken, safeEqual, sha256 } from './crypto.ts';
import * as repo from './db.ts';
import { consentPage, loginPage, messagePage } from './pages.ts';
import { checkCsrf, csrfToken, currentSession } from './session.ts';

export const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

const isLoopback = (u: URL) =>
  u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');

/** Whether a client may register this redirect URI at all. */
export function redirectAllowed(uri: string, extra: string | undefined): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  const exact = [
    CLAUDE_CALLBACK,
    ...(extra ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ];
  return exact.includes(uri) || isLoopback(u);
}

/** Whether a request's redirect URI matches a registered one. Loopback URIs match on any port
 * (RFC 8252 section 7.3), because Claude Code and the MCP Inspector pick a new port each time. */
export function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (!isLoopback(u)) return false;
  return registered.some((r) => {
    const v = new URL(r);
    return isLoopback(v) && v.hostname === u.hostname && v.pathname === u.pathname && v.search === u.search;
  });
}

const tokenError = (c: Context, error: string, description: string, status: 400 | 401 = 400) =>
  c.json({ error, error_description: description }, status, { 'Cache-Control': 'no-store' });

const AUTHORIZE_PARAMS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource',
] as const;

export function oauthRoutes(app: Hono<AppEnv>): void {
  app.get('/.well-known/oauth-protected-resource/*', (c) => protectedResource(c));
  app.get('/.well-known/oauth-protected-resource', (c) => protectedResource(c));

  app.get('/.well-known/oauth-authorization-server', (c) => {
    const base = c.var.env.config.PUBLIC_URL;
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp'],
    });
  });

  app.post('/register', async (c) => {
    const env = c.var.env;
    let body: { redirect_uris?: unknown; client_name?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_client_metadata', error_description: 'Body must be JSON' }, 400);
    }
    const uris = body.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > 10 ||
      !uris.every((u) => typeof u === 'string')
    ) {
      return c.json(
        { error: 'invalid_redirect_uri', error_description: 'redirect_uris must list 1 to 10 URIs' },
        400,
      );
    }
    const bad = uris.find((u) => !redirectAllowed(u, env.config.EXTRA_REDIRECT_URIS));
    if (bad) {
      return c.json(
        { error: 'invalid_redirect_uri', error_description: `Redirect URI not allowed: ${bad}` },
        400,
      );
    }
    const name =
      typeof body.client_name === 'string' && body.client_name.trim()
        ? body.client_name.slice(0, 80)
        : 'An app';
    const client = { client_id: randomToken(16), redirect_uris: uris as string[], name };
    await repo.saveClient(env.db, client);
    return c.json(
      {
        client_id: client.client_id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: name,
        redirect_uris: client.redirect_uris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
      201,
    );
  });

  app.get('/authorize', async (c) => {
    const params = Object.fromEntries(AUTHORIZE_PARAMS.map((k) => [k, c.req.query(k) ?? '']));
    return authorize(c, params, 'GET');
  });

  app.post('/authorize', async (c) => {
    const form = await c.req.parseBody();
    const params = Object.fromEntries(AUTHORIZE_PARAMS.map((k) => [k, String(form[k] ?? '')]));
    return authorize(c, params, 'POST', form);
  });

  app.post('/token', async (c) => {
    const env = c.var.env;
    const form = await c.req.parseBody();
    const get = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : '');
    const clientId = get('client_id');

    if (get('grant_type') === 'authorization_code') {
      const code = await repo.takeCode(env.db, await sha256(get('code')));
      if (!code || code.expires_at < Date.now())
        return tokenError(c, 'invalid_grant', 'Code is invalid or expired');
      if (!safeEqual(code.client_id, clientId))
        return tokenError(c, 'invalid_grant', 'Code was issued to another client');
      if (code.redirect_uri !== get('redirect_uri'))
        return tokenError(c, 'invalid_grant', 'redirect_uri does not match');
      const verifier = get('code_verifier');
      if (
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        !safeEqual(await sha256(verifier), code.code_challenge)
      ) {
        return tokenError(c, 'invalid_grant', 'PKCE verification failed');
      }
      return c.json(await issueTokens(c, clientId, randomToken(16)), 200, { 'Cache-Control': 'no-store' });
    }

    if (get('grant_type') === 'refresh_token') {
      const hash = await sha256(get('refresh_token'));
      const t = await repo.getToken(env.db, hash, 'refresh');
      if (!t || !safeEqual(t.client_id, clientId))
        return tokenError(c, 'invalid_grant', 'Refresh token is invalid');
      if (t.revoked_at !== null || !(await repo.useRefreshToken(env.db, hash))) {
        // A used refresh token came back: someone copied it. End the whole sign-in.
        await repo.revokeFamily(env.db, t.family_id);
        return tokenError(c, 'invalid_grant', 'Refresh token was already used; sign in again');
      }
      if (t.expires_at < Date.now()) return tokenError(c, 'invalid_grant', 'Refresh token expired');
      return c.json(await issueTokens(c, clientId, t.family_id), 200, { 'Cache-Control': 'no-store' });
    }

    return tokenError(c, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
  });
}

function protectedResource(c: Context<AppEnv>) {
  const base = c.var.env.config.PUBLIC_URL;
  return c.json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ['mcp'],
    bearer_methods_supported: ['header'],
    resource_name: 'Switchboard',
  });
}

async function issueTokens(c: Context<AppEnv>, clientId: string, familyId: string) {
  const env = c.var.env;
  const access = randomToken();
  const refresh = randomToken();
  const now = Date.now();
  await repo.pruneTokens(env.db);
  await repo.saveToken(env.db, {
    token_hash: await sha256(access),
    kind: 'access',
    client_id: clientId,
    family_id: familyId,
    expires_at: now + ACCESS_TTL_S * 1000,
  });
  await repo.saveToken(env.db, {
    token_hash: await sha256(refresh),
    kind: 'refresh',
    client_id: clientId,
    family_id: familyId,
    expires_at: now + REFRESH_TTL_MS,
  });
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    scope: 'mcp',
  };
}

async function authorize(
  c: Context<AppEnv>,
  p: Record<string, string>,
  method: 'GET' | 'POST',
  form?: Record<string, unknown>,
) {
  const env = c.var.env;
  // Until the client and redirect URI check out, errors are shown here and never redirected.
  const client = p.client_id ? await repo.getClient(env.db, p.client_id) : undefined;
  if (!client)
    return c.html(
      messagePage('Sign-in failed', 'Unknown app (client_id). Remove and re-add the connector.'),
      400,
    );
  if (!p.redirect_uri || !redirectMatches(client.redirect_uris, p.redirect_uri)) {
    return c.html(
      messagePage('Sign-in failed', 'This redirect address is not registered for this app.'),
      400,
    );
  }

  const back = (q: Record<string, string>) => {
    const u = new URL(p.redirect_uri as string);
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    if (p.state) u.searchParams.set('state', p.state);
    u.searchParams.set('iss', env.config.PUBLIC_URL);
    return c.redirect(u.toString(), 302);
  };

  if (p.response_type !== 'code') return back({ error: 'unsupported_response_type' });
  if (!p.code_challenge || p.code_challenge_method !== 'S256') {
    return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required' });
  }
  const resource = `${env.config.PUBLIC_URL}/mcp`;
  if (p.resource && p.resource !== resource && p.resource !== env.config.PUBLIC_URL) {
    return back({ error: 'invalid_target', error_description: `resource must be ${resource}` });
  }

  const session = await currentSession(c, env);
  if (!session) {
    const query = new URLSearchParams(Object.entries(p).filter(([, v]) => v)).toString();
    return c.html(loginPage(`/authorize?${query}`));
  }

  if (method === 'GET') {
    const target = new URL(p.redirect_uri);
    return c.html(
      consentPage({
        csrf: await csrfToken(env, session),
        clientName: client.name,
        redirectHost: target.host,
        loopback: target.hostname === 'localhost' || target.hostname === '127.0.0.1',
        params: Object.fromEntries(Object.entries(p).filter(([, v]) => v)),
      }),
    );
  }

  if (!(await checkCsrf(env, session, form?.csrf))) {
    return c.html(messagePage('Sign-in failed', 'The form expired. Go back to Claude and try again.'), 403);
  }
  if (form?.decision !== 'allow') return back({ error: 'access_denied' });

  const code = randomToken();
  await repo.saveCode(env.db, {
    code_hash: await sha256(code),
    client_id: client.client_id,
    redirect_uri: p.redirect_uri,
    code_challenge: p.code_challenge,
    expires_at: Date.now() + CODE_TTL_MS,
  });
  return back({ code });
}

/** Checks the bearer token on an MCP request. */
export async function bearerValid(c: Context<AppEnv>): Promise<boolean> {
  const header = c.req.header('Authorization') ?? '';
  const m = /^Bearer ([A-Za-z0-9_-]{20,})$/.exec(header);
  if (!m?.[1]) return false;
  const t = await repo.getToken(c.var.env.db, await sha256(m[1]), 'access');
  return !!t && t.revoked_at === null && t.expires_at > Date.now();
}

export function unauthorized(c: Context<AppEnv>) {
  const meta = `${c.var.env.config.PUBLIC_URL}/.well-known/oauth-protected-resource`;
  const hasToken = !!c.req.header('Authorization');
  return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }, 401, {
    'WWW-Authenticate': `Bearer resource_metadata="${meta}"${hasToken ? ', error="invalid_token"' : ''}`,
  });
}
