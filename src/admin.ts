// The owner's admin pages, and the flows that connect accounts.
import type { Context, Hono } from 'hono';
import { html } from 'hono/html';
import type { AppEnv } from './app.ts';
import type { Env } from './config.ts';
import { randomToken, sha256 } from './crypto.ts';
import * as repo from './db.ts';
import { guideFor, placeFor } from './guides.ts';
import { adminHeader, guidePage, infoPage, layout, loginPage, messagePage } from './pages.ts';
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

const LABEL_MAX = 40;
const LABEL_HELP = `Give the account a name of up to ${LABEL_MAX} characters, other than "all".`;

/** Names are free text. Claude picks an account by its name, so names are unique per app, ignoring case. */
function cleanLabel(value: unknown): string | undefined {
  const label = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const bad =
    !label || label.length > LABEL_MAX || label.toLowerCase() === 'all' || [...label].some((ch) => ch < ' ');
  return bad ? undefined : label;
}
const PENDING_TTL_MS = 10 * 60 * 1000;

const callbackUrl = (env: Env, provider: string) => `${env.config.PUBLIC_URL}/callback/${provider}`;

const configured = (env: Env, p: Provider) =>
  p.auth.kind === 'api_key' || (!!p.auth.clientId(env) && !!p.auth.clientSecret(env));

const done = (c: Context, msg: string, tone: 'ok' | 'bad' = 'ok') =>
  c.redirect(`/admin?msg=${encodeURIComponent(msg)}${tone === 'bad' ? '&tone=bad' : ''}`, 303);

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
    return c.html(
      await dashboard(
        c.var.env,
        await csrfToken(c.var.env, g.session),
        c.req.query('msg'),
        c.req.query('tone') === 'bad',
      ),
    );
  });

  app.get('/admin/activity', async (c) => {
    const g = await guard(c, false);
    if (g instanceof Response) return g;
    const rows = await repo.recentAudit(c.var.env.db);
    return c.html(
      layout(
        'Activity',
        html`${adminHeader('activity', await csrfToken(c.var.env, g.session))}
<h1>Recent tool calls</h1>
<div class="card"><div class="table-wrap"><table>
<tr><th>Time (UTC)</th><th>Tool</th><th>Account</th><th>Result</th><th>ms</th></tr>
${rows.map(
  (
    r,
  ) => html`<tr><td>${new Date(r.ts).toISOString().replace('T', ' ').slice(0, 19)}</td><td><code>${r.tool}</code></td>
<td>${r.label ? `${r.provider}:${r.label}` : '—'}</td><td><span class="pill ${r.ok ? '' : 'bad'}">${r.ok ? 'ok' : r.error_code}</span></td><td>${r.duration_ms}</td></tr>`,
)}
</table></div>
<p class="hint">Only the tool, account, result and time are recorded, never what was searched or read.</p></div>`,
      ),
    );
  });

  app.get('/admin/guide/:provider', async (c) => {
    const g = await guard(c, false);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const p = providerById(c.req.param('provider'));
    const guide = p && guideFor(p.id, placeFor(env.config.PUBLIC_URL));
    if (!p || !guide) return c.html(messagePage('No guide', 'There is no guide for that app.'), 404);
    return c.html(guidePage(p.displayName, guide, await csrfToken(env, g.session)));
  });

  app.post('/admin/connect/:provider', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const p = providerById(c.req.param('provider'));
    if (!p || p.auth.kind !== 'oauth2' || !configured(env, p))
      return done(c, 'That app is not set up.', 'bad');
    const label = cleanLabel(g.form.label);
    if (!label) return done(c, LABEL_HELP, 'bad');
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
    const label = cleanLabel(g.form.label);
    const key = String(g.form.key ?? '').trim();
    if (!label) return done(c, LABEL_HELP, 'bad');
    if (!key) return done(c, `Paste the ${p.displayName} key.`, 'bad');
    try {
      return done(c, await store(env, p, label, 'api_key', { api_key: key }, ''));
    } catch (e) {
      const refused = e instanceof ToolError && e.code === 'needs_reauth';
      return done(
        c,
        refused
          ? `${p.displayName} didn't accept that key. Check you copied all of it, from the right workspace.`
          : `Could not add the ${p.displayName} key: ${e instanceof ToolError ? e.message : 'unexpected error'}`,
        'bad',
      );
    }
  });

  app.post('/admin/accounts/:id/:action', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const a = await repo.getAccount(env.db, c.req.param('id'));
    const p = a && providerById(a.provider);
    if (!a || !p) return done(c, 'That account no longer exists.', 'bad');
    switch (c.req.param('action')) {
      case 'rename': {
        const label = cleanLabel(g.form.label);
        if (!label) return done(c, LABEL_HELP, 'bad');
        const clash = await repo.findAccount(env.db, a.provider, label);
        if (clash && clash.id !== a.id)
          return done(c, `Another ${p.displayName} account is already labelled "${label}".`, 'bad');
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
            'bad',
          );
        }
      default:
        return done(c, 'Unknown action.', 'bad');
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

const LOGO: Record<string, [string, string]> = {
  google: ['G', '#4285f4'],
  slack: ['S', '#4a154b'],
  notion: ['N', '#191919'],
  linear: ['L', '#5e6ad2'],
};

async function dashboard(env: Env, csrf: string, msg?: string, bad = false) {
  const accounts = await repo.listAccounts(env.db);
  const csrfField = html`<input type="hidden" name="csrf" value="${csrf}">`;
  const labelInput = html`<input type="text" name="label" placeholder="Name, e.g. Work" required maxlength="${LABEL_MAX}" title="${LABEL_HELP}" autocomplete="off">`;
  const app = (p: Provider) => {
    const mine = accounts.filter((a) => a.provider === p.id);
    const canOAuth = p.auth.kind === 'oauth2' && configured(env, p);
    const [letter, color] = LOGO[p.id] ?? [p.displayName.charAt(0), '#666'];
    const row = (a: (typeof mine)[number]) => html`<div class="acct">
  <div class="who"><div class="label">${a.label}</div><div class="sub">${a.display_name}</div></div>
  <span class="pill ${a.status === 'active' ? '' : 'bad'}">${a.status === 'active' ? 'Active' : 'Needs reconnect'}</span>
  <div class="actions">
    <form method="post" action="/admin/accounts/${a.id}/test">${csrfField}<button class="small" type="submit">Test</button></form>
    ${
      canOAuth
        ? html`<form method="post" action="/admin/connect/${p.id}">${csrfField}<input type="hidden" name="label" value="${a.label}"><button class="small" type="submit">Reconnect</button></form>`
        : ''
    }
    <details class="more"><summary class="btn small" aria-label="More actions for ${a.label}">More</summary>
      <div class="menu">
        <form method="post" action="/admin/accounts/${a.id}/rename">${csrfField}
          <input type="text" name="label" value="${a.label}" aria-label="New name" required maxlength="${LABEL_MAX}"><button class="small" type="submit">Rename</button></form>
        <form method="post" action="/admin/accounts/${a.id}/remove">${csrfField}<button class="small danger" type="submit">Remove ${a.label}</button></form>
      </div>
    </details>
  </div>
</div>`;
    const add =
      p.auth.kind === 'api_key'
        ? html`<form method="post" action="/admin/apikey/${p.id}">${csrfField}${labelInput}
      <input type="password" name="key" placeholder="${p.displayName} key" required autocomplete="off" aria-label="${p.displayName} key">
      <button class="primary" type="submit">Add ${p.displayName}</button></form>
      <p class="hint">Not sure where to get a key? <a href="/admin/guide/${p.id}">Follow the setup guide</a>.</p>`
        : canOAuth
          ? html`<form method="post" action="/admin/connect/${p.id}">${csrfField}${labelInput}
      <button class="primary" type="submit">Connect ${p.displayName}</button></form>`
          : html`<p class="hint" style="margin:0">${p.displayName} needs a one-time setup first. <a href="/admin/guide/${p.id}">Follow the setup guide</a>.</p>`;
    return html`<section class="card app">
  <div class="app-head"><span class="logo" style="background:${color}">${letter}</span><h3>${p.displayName}</h3>
    <span class="count">${mine.length} ${mine.length === 1 ? 'account' : 'accounts'}</span>
    <a class="guide-link" href="/admin/guide/${p.id}">Setup guide</a></div>
  ${mine.length ? mine.map(row) : html`<div class="empty">No ${p.displayName} accounts yet.</div>`}
  <div class="add">${add}</div>
</section>`;
  };
  return layout(
    'Accounts',
    html`${adminHeader('accounts', csrf)}
${msg ? html`<div class="flash ${bad ? 'bad' : ''}" role="status">${msg}</div>` : ''}
<h1>Accounts</h1>
<div class="card connector"><span class="muted">Claude connector URL</span><code>${env.config.PUBLIC_URL}/mcp</code></div>
<h2>Apps</h2>
${PROVIDERS.map(app)}
<h2>Claude sign-ins</h2>
<div class="card split">
  <span class="muted">Signs Claude out everywhere. Claude asks you to sign in again next time.</span>
  <form method="post" action="/admin/revoke-sessions">${csrfField}<button class="danger" type="submit">Revoke all Claude sessions</button></form>
</div>`,
  );
}
