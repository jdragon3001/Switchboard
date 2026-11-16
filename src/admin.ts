// The owner's admin pages, and the flows that connect accounts.
import type { Context, Hono } from 'hono';
import { html } from 'hono/html';
import type { AppEnv } from './app.ts';
import type { Env } from './config.ts';
import { randomToken, sha256 } from './crypto.ts';
import * as repo from './db.ts';
import { infoPage, layout, loginPage, messagePage } from './pages.ts';
import { PROVIDERS, providerById } from './providers/index.ts';
import { CallCtx, type OAuthSpec, type Provider, ToolError } from './providers/kit.ts';
import {
  checkCsrf,
  checkPassword,
  csrfToken,
  currentSession,
  endSession,
  safeReturnTo,
  startSession,
} from './session.ts';

const LABEL = /^[a-z0-9][a-z0-9_-]{0,30}$/;
const LABEL_HELP = 'Labels use lowercase letters, numbers, - and _, such as "work".';
const PENDING_TTL_MS = 10 * 60 * 1000;

const callbackUrl = (env: Env, provider: string) => `${env.config.PUBLIC_URL}/callback/${provider}`;

const configured = (env: Env, p: Provider) =>
  p.auth.kind === 'api_key' || (!!p.auth.clientId(env) && !!p.auth.clientSecret(env));

const done = (c: Context, msg: string) => c.redirect(`/admin?msg=${encodeURIComponent(msg)}`, 303);

/** Requires a signed-in owner and, for form posts, a valid CSRF token. Returns the session or a response. */
async function guard(
  c: Context<AppEnv>,
  checkForm: boolean,
): Promise<{ session: string; form: Record<string, unknown> } | Response> {
  const env = c.var.env;
  const session = await currentSession(c, env);
  if (!session) return c.redirect(`/admin/login?return_to=${encodeURIComponent(c.req.path)}`, 303);
  const form = checkForm ? await c.req.parseBody() : {};
  if (checkForm && !(await checkCsrf(env, session, form.csrf))) {
    return c.html(messagePage('Form expired', 'Reload the admin page and try again.'), 403);
  }
  return { session, form };
}

export function adminRoutes(app: Hono<AppEnv>): void {
  app.get('/admin/login', (c) => c.html(loginPage(safeReturnTo(c.req.query('return_to')))));

  app.post('/admin/login', async (c) => {
    const env = c.var.env;
    const form = await c.req.parseBody();
    const returnTo = safeReturnTo(form.return_to);
    if (typeof form.password !== 'string' || !(await checkPassword(env, form.password))) {
      return c.html(loginPage(returnTo, 'Wrong password.'), 401);
    }
    await startSession(c, env);
    return c.redirect(returnTo, 303);
  });

  app.post('/admin/logout', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    endSession(c);
    return c.redirect('/admin/login', 303);
  });

  app.get('/admin', async (c) => {
    const g = await guard(c, false);
    if (g instanceof Response) return g;
    return c.html(await dashboard(c.var.env, await csrfToken(c.var.env, g.session), c.req.query('msg')));
  });

  app.get('/admin/activity', async (c) => {
    const g = await guard(c, false);
    if (g instanceof Response) return g;
    const rows = await repo.recentAudit(c.var.env.db);
    return c.html(
      layout(
        'Activity',
        html`<nav><a href="/admin">Accounts</a><a href="/admin/activity">Activity</a></nav>
<h1>Recent tool calls</h1>
<div class="card"><table>
<tr><th>Time (UTC)</th><th>Tool</th><th>Account</th><th>Result</th><th>ms</th></tr>
${rows.map(
  (
    r,
  ) => html`<tr><td>${new Date(r.ts).toISOString().replace('T', ' ').slice(0, 19)}</td><td><code>${r.tool}</code></td>
<td>${r.label ? `${r.provider}:${r.label}` : '—'}</td><td class="${r.ok ? 'ok' : 'bad'}">${r.ok ? 'ok' : r.error_code}</td><td>${r.duration_ms}</td></tr>`,
)}
</table>
<p class="muted">Only the tool, account, result and time are recorded, never what was searched or read.</p></div>`,
      ),
    );
  });

  app.post('/admin/connect/:provider', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const p = providerById(c.req.param('provider'));
    if (!p || p.auth.kind !== 'oauth2' || !configured(env, p)) return done(c, 'That app is not set up.');
    const label = String(g.form.label ?? '')
      .trim()
      .toLowerCase();
    if (!LABEL.test(label) || label === 'all') return done(c, LABEL_HELP);
    const state = randomToken();
    const verifier = randomToken(48);
    await repo.savePending(env.db, {
      state_hash: await sha256(state),
      provider: p.id,
      label,
      verifier,
      expires_at: Date.now() + PENDING_TTL_MS,
    });
    return c.redirect(await authorizeUrl(env, p, p.auth, state, verifier), 303);
  });

  app.get('/callback/:provider', async (c) => {
    const g = await guard(c, false);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const pending = await repo.takePending(env.db, await sha256(c.req.query('state') ?? ''));
    const p = providerById(c.req.param('provider'));
    if (
      !pending ||
      pending.expires_at < Date.now() ||
      !p ||
      p.id !== pending.provider ||
      p.auth.kind !== 'oauth2'
    ) {
      return c.html(
        messagePage(
          'Connection failed',
          'This sign-in link expired or was already used. Start again from the admin page.',
        ),
        400,
      );
    }
    const error = c.req.query('error');
    if (error) return done(c, `${p.displayName} sign-in was cancelled (${error}).`);
    try {
      const cred = await exchangeCode(env, p, p.auth, c.req.query('code') ?? '', pending.verifier);
      const msg = await store(env, p, pending.label, 'oauth2', cred, p.auth.scopes.join(' '));
      return done(c, msg);
    } catch (e) {
      return done(
        c,
        `Could not connect ${p.displayName}: ${e instanceof ToolError ? e.message : 'unexpected error'}`,
      );
    }
  });

  app.post('/admin/apikey/:provider', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const p = providerById(c.req.param('provider'));
    if (!p || p.auth.kind !== 'api_key') return done(c, 'That app does not use API keys.');
    const label = String(g.form.label ?? '')
      .trim()
      .toLowerCase();
    const key = String(g.form.key ?? '').trim();
    if (!LABEL.test(label) || label === 'all') return done(c, LABEL_HELP);
    if (!p.auth.keyPattern.test(key)) return done(c, `That doesn't look like a ${p.displayName} key.`);
    try {
      return done(c, await store(env, p, label, 'api_key', { api_key: key }, ''));
    } catch (e) {
      return done(
        c,
        `Could not add the ${p.displayName} key: ${e instanceof ToolError ? e.message : 'unexpected error'}`,
      );
    }
  });

  app.post('/admin/accounts/:id/:action', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const a = await repo.getAccount(env.db, c.req.param('id'));
    const p = a && providerById(a.provider);
    if (!a || !p) return done(c, 'That account no longer exists.');
    switch (c.req.param('action')) {
      case 'rename': {
        const label = String(g.form.label ?? '')
          .trim()
          .toLowerCase();
        if (!LABEL.test(label) || label === 'all') return done(c, LABEL_HELP);
        const clash = await repo.findAccount(env.db, a.provider, label);
        if (clash && clash.id !== a.id)
          return done(c, `Another ${p.displayName} account is already labelled "${label}".`);
        await repo.renameAccount(env.db, a.id, label);
        return done(c, `Renamed to "${label}".`);
      }
      case 'remove':
        await repo.deleteAccount(env.db, a.id);
        return done(
          c,
          `Removed ${p.displayName} account "${a.label}". Its token was deleted from Switchboard.`,
        );
      case 'test':
        try {
          const who = await p.whoami(new CallCtx(env, p, a));
          await repo.setAccountStatus(env.db, a.id, 'active');
          return done(c, `${p.displayName} "${a.label}" works: signed in as ${who.displayName}.`);
        } catch (e) {
          return done(
            c,
            `${p.displayName} "${a.label}" failed: ${e instanceof ToolError ? e.message : 'unexpected error'}`,
          );
        }
      default:
        return done(c, 'Unknown action.');
    }
  });

  app.post('/admin/revoke-sessions', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    await repo.revokeAllTokens(c.var.env.db);
    return done(c, 'Every Claude sign-in was revoked. Claude will ask you to sign in again.');
  });

  // Public pages Google's consent-screen settings link to.
  app.get('/', (c) =>
    c.html(
      infoPage(
        'Switchboard',
        html`<p>A private, self-hosted bridge between Claude and the owner's own accounts. It has one user: its owner.</p><p><a href="/admin">Owner sign-in</a></p>`,
      ),
    ),
  );
  app.get('/privacy', (c) =>
    c.html(
      infoPage(
        'Privacy',
        html`<p>This Switchboard server is run by one person for their own use. It stores sign-in tokens for that person's own accounts, encrypted, and uses them only to answer that person's requests through Claude. It keeps no copies of email, files, messages or calendar data, and it shares nothing with anyone else. The activity log records only which tool ran, on which account, and whether it worked.</p>`,
      ),
    ),
  );
  app.get('/terms', (c) =>
    c.html(
      infoPage(
        'Terms',
        html`<p>This is a private server for its owner's personal use. It offers no service to anyone else.</p>`,
      ),
    ),
  );
}

async function authorizeUrl(
  env: Env,
  p: Provider,
  auth: OAuthSpec,
  state: string,
  verifier: string,
): Promise<string> {
  const u = new URL(auth.authorizeUrl);
  u.searchParams.set('client_id', auth.clientId(env) ?? '');
  u.searchParams.set('redirect_uri', callbackUrl(env, p.id));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set(
    auth.scopeParam ?? 'scope',
    auth.scopes.join(auth.scopeParam === 'user_scope' ? ',' : ' '),
  );
  u.searchParams.set('state', state);
  if (auth.pkce) {
    u.searchParams.set('code_challenge', await sha256(verifier));
    u.searchParams.set('code_challenge_method', 'S256');
  }
  for (const [k, v] of Object.entries(auth.extraParams ?? {})) u.searchParams.set(k, v);
  return u.toString();
}

async function exchangeCode(env: Env, p: Provider, auth: OAuthSpec, code: string, verifier: string) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: callbackUrl(env, p.id),
    client_id: auth.clientId(env) ?? '',
    client_secret: auth.clientSecret(env) ?? '',
  });
  if (auth.pkce) body.set('code_verifier', verifier);
  const res = await env.fetch(auth.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof json.error === 'string') {
    throw new ToolError(
      'upstream_error',
      `${p.displayName} refused the sign-in (${String(json.error ?? res.status)})`,
    );
  }
  return auth.parseToken(json);
}

/** Checks the credential with whoami(), then saves it. Reconnecting an account updates it in place. */
async function store(
  env: Env,
  p: Provider,
  label: string,
  kind: 'oauth2' | 'api_key',
  cred: repo.Credential,
  scopes: string,
): Promise<string> {
  const who = await p.whoami(new CallCtx(env, p, { id: 'new', label }, cred));
  const existing = await repo.findAccountByExternalId(env.db, p.id, who.externalId);
  const clash = await repo.findAccount(env.db, p.id, label);
  if (clash && clash.id !== existing?.id) {
    throw new ToolError(
      'invalid_input',
      `the label "${label}" is already used by ${clash.display_name}. Pick another label, or remove that account first.`,
    );
  }
  const id = existing?.id ?? randomToken(12);
  await repo.saveAccount(
    env.db,
    env.keys,
    { id, provider: p.id, label, external_id: who.externalId, display_name: who.displayName, scopes },
    kind,
    cred,
  );
  return existing
    ? `Reconnected ${p.displayName} "${label}" (${who.displayName}).`
    : `Connected ${p.displayName} "${label}" (${who.displayName}).`;
}

async function dashboard(env: Env, csrf: string, msg?: string) {
  const accounts = await repo.listAccounts(env.db);
  const csrfField = html`<input type="hidden" name="csrf" value="${csrf}">`;
  const section = (p: Provider) => {
    const mine = accounts.filter((a) => a.provider === p.id);
    const isOAuth = p.auth.kind === 'oauth2';
    return html`<h2>${p.displayName}</h2>
<div class="card">
  ${
    mine.length
      ? html`<table><tr><th>Label</th><th>Account</th><th>Status</th><th></th></tr>
    ${mine.map(
      (a) => html`<tr>
      <td><form class="inline" method="post" action="/admin/accounts/${a.id}/rename">${csrfField}
        <input type="text" name="label" value="${a.label}" size="10" aria-label="Label"><button type="submit">Rename</button></form></td>
      <td>${a.display_name}</td>
      <td class="${a.status === 'active' ? 'ok' : 'bad'}">${a.status === 'active' ? 'active' : 'needs reconnect'}</td>
      <td>
        <form class="inline" method="post" action="/admin/accounts/${a.id}/test">${csrfField}<button type="submit">Test</button></form>
        ${
          isOAuth && configured(env, p)
            ? html`<form class="inline" method="post" action="/admin/connect/${p.id}">${csrfField}<input type="hidden" name="label" value="${a.label}"><button type="submit">Reconnect</button></form>`
            : ''
        }
        <form class="inline" method="post" action="/admin/accounts/${a.id}/remove">${csrfField}<button class="danger" type="submit">Remove</button></form>
      </td></tr>`,
    )}</table>`
      : html`<p class="muted">No ${p.displayName} accounts yet.</p>`
  }
  ${
    !configured(env, p)
      ? html`<p class="muted">Set ${p.id.toUpperCase()}_CLIENT_ID and ${p.id.toUpperCase()}_CLIENT_SECRET to connect ${p.displayName}. See docs/providers.md.</p>`
      : isOAuth
        ? html`<form class="inline" method="post" action="/admin/connect/${p.id}">${csrfField}
      <input type="text" name="label" placeholder="label, e.g. work" required pattern="[a-z0-9][a-z0-9_\\-]{0,30}">
      <button class="primary" type="submit">Connect ${p.displayName}</button></form>`
        : html`<form class="inline" method="post" action="/admin/apikey/${p.id}">${csrfField}
      <input type="text" name="label" placeholder="label, e.g. work" required pattern="[a-z0-9][a-z0-9_\\-]{0,30}">
      <input type="password" name="key" placeholder="${p.displayName} key" required autocomplete="off">
      <button class="primary" type="submit">Add ${p.displayName} key</button></form>
      <p class="muted">Get a key at <a href="${p.auth.kind === 'api_key' ? p.auth.helpUrl : ''}">${p.auth.kind === 'api_key' ? p.auth.helpUrl : ''}</a>.</p>`
  }
</div>`;
  };
  return layout(
    'Accounts',
    html`<nav><a href="/admin">Accounts</a><a href="/admin/activity">Activity</a></nav>
<h1>Switchboard</h1>
${msg ? html`<div class="card"><p>${msg}</p></div>` : ''}
<div class="card"><p>Claude connector URL: <code>${env.config.PUBLIC_URL}/mcp</code></p></div>
${PROVIDERS.map(section)}
<h2>Claude sign-ins</h2>
<div class="card row">
  <form class="inline" method="post" action="/admin/revoke-sessions">${csrfField}<button class="danger" type="submit">Revoke all Claude sessions</button></form>
  <form class="inline" method="post" action="/admin/logout">${csrfField}<button type="submit">Sign out</button></form>
</div>`,
  );
}
