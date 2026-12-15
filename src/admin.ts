// The owner's admin pages, and the flows that connect accounts.
import type { Context, Hono } from 'hono';
import { html, raw } from 'hono/html';
import { decide } from './agent.ts';
import type { AppEnv } from './app.ts';
import type { Env } from './config.ts';
import { randomToken, sha256 } from './crypto.ts';
import * as repo from './db.ts';
import { guideFor, placeFor } from './guides.ts';
import { adminNav, guidePage, infoPage, layout, loginPage, messagePage } from './pages.ts';
import { accountFacts, PROVIDERS, providerById } from './providers/index.ts';
import { CallCtx, missingScopes, type OAuthSpec, type Provider, ToolError } from './providers/kit.ts';
import { ACTION_NAMES, type Limits, limitsFor, saveLimits } from './providers/limits.ts';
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
  p.auth.kind !== 'oauth2' || (!!p.auth.clientId(env) && !!p.auth.clientSecret(env));

const MODE_TEXT: Record<repo.Mode, [string, string]> = {
  auto: ['Auto', 'Claude makes changes straight away. Each result names the account and where it went.'],
  chat: [
    'Ask in the chat',
    'Claude shows you each change in the chat and asks before making it. Start a new chat after picking this. In claude.ai, keep the tools that change things on "Needs approval": Claude does the asking there, and "Always allow" turns it off.',
  ],
  ask: [
    'Ask in Switchboard',
    'Each change waits until you approve it here or in the menu-bar app. This also works when nobody is watching the chat.',
  ],
  read_only: [
    'Read-only',
    'Claude can search and read, and changes nothing. Opening an Instagram or LinkedIn chat still shows the other person "Seen".',
  ],
};

const done = (c: Context, msg: string, tone: 'ok' | 'bad' = 'ok', page = '/admin') =>
  c.redirect(`${page}?msg=${encodeURIComponent(msg)}${tone === 'bad' ? '&tone=bad' : ''}`, 303);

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
    const csrf = await csrfToken(c.var.env, g.session);
    return c.html(
      layout(
        'Activity',
        html`${await waitingFor(c.var.env, csrf, '/admin/activity')}<div class="page-head"><h1>Activity</h1><p>Recent tool calls from Claude</p></div>
<div class="panel"><div class="table-wrap"><table>
<tr><th>Time (UTC)</th><th>Tool</th><th>Account</th><th>Result</th><th>Duration</th></tr>
${rows.map(
  (
    r,
  ) => html`<tr><td class="num">${new Date(r.ts).toISOString().replace('T', ' ').slice(0, 19)}</td><td>${r.tool}</td>
<td>${r.label ? `${r.provider} · ${r.label}` : html`<span class="muted">—</span>`}</td>
<td><span class="status ${r.ok ? '' : 'bad'}">${r.ok ? 'OK' : r.error_code}</span></td><td class="num">${r.duration_ms} ms</td></tr>`,
)}
</table></div></div>
<p class="foot">Only the tool, account, result and time are recorded, never what was searched or read.</p>`,
        adminNav('activity', csrf),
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
    const csrf = await csrfToken(env, g.session);
    const waiting = await waitingFor(env, csrf, `/admin/guide/${p.id}`);
    return c.html(guidePage(p.displayName, guide, csrf, waiting));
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

  // The state is the proof: only a signed-in owner can start a connection, it is random, and it works once. The
  // browser finishing it may hold no session, because the Mac app starts connections in its own window and Google
  // only signs people in in a normal browser.
  app.get('/callback/:provider', async (c) => {
    const env = c.var.env;
    const session = await currentSession(c, env);
    const finish = (msg: string, ok: boolean) =>
      session
        ? done(c, msg, ok ? 'ok' : 'bad')
        : c.html(
            messagePage(
              ok ? 'All set' : 'Not connected',
              `${msg} Go back to the Switchboard app.`,
              ok ? 'ok' : 'bad',
            ),
            ok ? 200 : 400,
          );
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
    if (c.req.query('error')) return finish(`${p.displayName} sign-in was cancelled.`, false);
    try {
      const cred = await exchangeCode(env, p, p.auth, c.req.query('code') ?? '', pending.verifier);
      return finish(await store(env, p, pending.label, 'oauth2', cred, p.auth.scopes.join(' ')), true);
    } catch (e) {
      return finish(
        `Could not connect ${p.displayName}: ${e instanceof ToolError ? e.message : 'unexpected error'}`,
        false,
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

  app.get('/admin/settings', async (c) => {
    const g = await guard(c, false);
    if (g instanceof Response) return g;
    return c.html(
      await settingsPage(
        c.var.env,
        await csrfToken(c.var.env, g.session),
        c.req.query('msg'),
        c.req.query('tone') === 'bad',
      ),
    );
  });

  app.post('/admin/mode', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const mode = g.form.mode as repo.Mode;
    if (!repo.MODES.includes(mode)) return done(c, 'Pick a mode.', 'bad', '/admin/settings');
    await repo.setMode(c.var.env.db, mode);
    return done(c, `Mode is now ${MODE_TEXT[mode][0]}.`, 'ok', '/admin/settings');
  });

  app.post('/admin/approvals/:id/:decision', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const approve = c.req.param('decision') === 'approve';
    const back = String(g.form.back ?? '');
    const page = /^\/admin(\/[a-z]+)*$/.test(back) ? back : '/admin';
    const status = await decide(c.var.env, c.req.param('id'), approve);
    const msg =
      status === 'expired'
        ? 'That change already expired or was decided.'
        : approve
          ? 'Approved. Claude sees the result. Instagram and LinkedIn actions run on your Mac, so they can take a few minutes.'
          : 'Denied. Nothing was changed.';
    return done(c, msg, status === 'expired' ? 'bad' : 'ok', page);
  });

  app.post('/admin/limits/:id', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const a = await repo.getAccount(env.db, c.req.param('id'));
    const auth = a && providerById(a.provider)?.auth;
    if (!a || auth?.kind !== 'browser')
      return done(c, 'That account no longer exists.', 'bad', '/admin/settings');
    if (g.form.reset) {
      await saveLimits(env, a.id, null);
      return done(c, `"${a.label}" is back to the recommended limits.`, 'ok', '/admin/settings');
    }
    const n = (k: string, min: number, max: number) => {
      const v = Number(g.form[k]);
      return Number.isFinite(v) && v >= min && v <= max ? Math.round(v) : undefined;
    };
    const actions: Limits['actions'] = {};
    for (const op of Object.keys(auth.limits.actions)) {
      const perDay = n(`${op}.perDay`, 0, 1000);
      const gapMin = n(`${op}.gapMin`, 0, 1440);
      const gapMax = n(`${op}.gapMax`, 0, 1440);
      if (perDay === undefined || gapMin === undefined || gapMax === undefined || gapMax < gapMin)
        return done(
          c,
          `Check the ${ACTION_NAMES[op]} numbers: whole numbers, and the longest gap not below the shortest.`,
          'bad',
          '/admin/settings',
        );
      actions[op] = { perDay, gapMin, gapMax };
    }
    const start = n('hours.start', 0, 23);
    const end = n('hours.end', 1, 24);
    const pause = n('pauseHours', 0, 720);
    if (start === undefined || end === undefined || pause === undefined)
      return done(c, 'Check the active hours and the pause.', 'bad', '/admin/settings');
    await saveLimits(env, a.id, { actions, hours: [start, end], pauseHours: pause });
    return done(c, `Saved the limits for "${a.label}".`, 'ok', '/admin/settings');
  });

  app.post('/admin/devices', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const name =
      String(g.form.name ?? '')
        .trim()
        .slice(0, 40) || 'Mac';
    const token = `sbd_${randomToken()}`;
    await repo.saveDevice(env.db, await sha256(token), name);
    return c.html(
      await settingsPage(env, await csrfToken(env, g.session), undefined, false, { name, token }),
    );
  });

  app.post('/admin/devices/:hash/remove', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    await repo.deleteDevice(c.var.env.db, c.req.param('hash'));
    return done(c, 'That Mac was unpaired. It can no longer reach Switchboard.', 'ok', '/admin/settings');
  });

  app.post('/admin/browser/:provider', async (c) => {
    const g = await guard(c, true);
    if (g instanceof Response) return g;
    const env = c.var.env;
    const p = providerById(c.req.param('provider'));
    if (p?.auth.kind !== 'browser') return done(c, 'Unknown app.', 'bad');
    const label = cleanLabel(g.form.label);
    const user = p.auth.username.safeParse(String(g.form.username ?? ''));
    if (!label) return done(c, LABEL_HELP, 'bad');
    if (!user.success)
      return done(c, `Type the ${p.displayName} username, such as ${p.auth.example}.`, 'bad');
    const shown = p.auth.show(user.data);
    if (await repo.findAccount(env.db, p.id, label))
      return done(c, `Another ${p.displayName} account is already named "${label}".`, 'bad');
    if (await repo.findAccountByExternalId(env.db, p.id, user.data))
      return done(c, `${shown} is already added.`, 'bad');
    await repo.saveAccountRow(env.db, {
      id: randomToken(12),
      provider: p.id,
      label,
      external_id: user.data,
      display_name: shown,
      status: 'needs_login',
      scopes: '',
    });
    return done(
      c,
      `Added ${p.displayName} "${label}" (${shown}). Now click Sign in next to it (this needs the Switchboard app on your Mac).`,
    );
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
  instagram: ['I', '#d62976'],
  linkedin: ['in', '#0a66c2'],
  google: ['G', '#4285f4'],
  slack: ['S', '#4a154b'],
  notion: ['N', '#37352f'],
  linear: ['L', '#5e6ad2'],
};

/** The changes waiting for a decision, at the top of every admin page. The Mac app swaps in a fresh #waiting. */
async function waitingFor(env: Env, csrf: string, page: string) {
  const approvals = await repo.pendingApprovals(env.db);
  const fields = html`<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="back" value="${page}">`;
  return html`<div id="waiting">${
    approvals.length
      ? html`<section class="group">
  <div class="group-head"><h2>Waiting for you</h2><span class="count">${approvals.length}</span></div>
  <div class="panel list">
    ${approvals.map(
      (a) => html`<div class="approval">
      <div><b>${a.action}</b> <span class="muted">· ${providerById(a.provider)?.displayName ?? a.provider} "${a.label}" (${a.display_name})</span></div>
      <div>${a.summary}</div>
      <pre>${a.details}</pre>
      <div class="actions">
        <form method="post" action="/admin/approvals/${a.id}/approve">${fields}<button class="primary" type="submit">Approve</button></form>
        <form method="post" action="/admin/approvals/${a.id}/deny">${fields}<button class="ghost" type="submit">Deny</button></form>
      </div></div>`,
    )}
  </div>
</section>`
      : ''
  }</div>`;
}

/** The account's address, opening onto every address it sends as when it has more than one. */
function sub(name: string, facts?: Record<string, unknown>) {
  const sendAs = (facts?.send_as as string[] | undefined) ?? [];
  if (sendAs.length < 2) return html`<span class="sub">${name}</span>`;
  return html`<details class="sendas"><summary class="sub" title="Addresses this account sends as">${name} <span class="chip">+${sendAs.length - 1}</span></summary>
    <div class="menu"><div class="menu-head">Sends as</div>${sendAs.map(
      (s) =>
        html`<div class="addr">${s}${s === facts?.default_from ? html` <span class="chip">default</span>` : ''}</div>`,
    )}</div></details>`;
}

async function dashboard(env: Env, csrf: string, msg?: string, bad = false) {
  const accounts = await repo.listAccounts(env.db);
  const facts = new Map(
    await Promise.all(accounts.map(async (a) => [a.id, await accountFacts(env, a)] as const)),
  );
  const csrfField = html`<input type="hidden" name="csrf" value="${csrf}">`;
  const labelInput = html`<input type="text" name="label" placeholder="Name, e.g. Work" required maxlength="${LABEL_MAX}" title="${LABEL_HELP}" autocomplete="off">`;
  const app = (p: Provider) => {
    const mine = accounts.filter((a) => a.provider === p.id);
    const canOAuth = p.auth.kind === 'oauth2' && configured(env, p);
    const [letter, color] = LOGO[p.id] ?? [p.displayName.charAt(0), '#666'];
    const row = (a: (typeof mine)[number]) => html`<div class="row">
  <span class="name">${a.label}</span>${sub(a.display_name, facts.get(a.id))}
  <div class="actions">
    ${
      p.auth.kind === 'browser'
        ? html`<a class="btn" href="switchboard://signin/${a.id}">${a.status === 'active' ? 'Sign in again' : 'Sign in'}</a>`
        : html`<form method="post" action="/admin/accounts/${a.id}/test">${csrfField}<button class="ghost" type="submit">Test</button></form>`
    }
    ${
      canOAuth
        ? html`<form method="post" action="/admin/connect/${p.id}">${csrfField}<input type="hidden" name="label" value="${a.label}"><button class="${missingScopes(p, a).length ? 'primary' : 'ghost'}" type="submit">${missingScopes(p, a).length ? 'Reconnect to allow more' : 'Reconnect'}</button></form>`
        : ''
    }
    <details class="more"><summary class="btn ghost" aria-label="More actions for ${a.label}">•••</summary>
      <div class="menu">
        <form method="post" action="/admin/accounts/${a.id}/rename">${csrfField}
          <input type="text" name="label" value="${a.label}" aria-label="New name" required maxlength="${LABEL_MAX}"><button type="submit">Rename</button></form>
        <form method="post" action="/admin/accounts/${a.id}/remove">${csrfField}<button class="danger" type="submit">Remove ${a.label}</button></form>
      </div>
    </details>
  </div>
  <span class="status ${a.status === 'active' ? '' : 'bad'}">${a.status === 'active' ? 'Active' : a.status === 'needs_login' ? 'Needs sign-in on the Mac' : 'Needs reconnect'}</span>
</div>`;
    const add =
      p.auth.kind === 'browser'
        ? html`<form method="post" action="/admin/browser/${p.id}">${csrfField}${labelInput}
      <input type="text" name="username" placeholder="Username" required maxlength="200" autocomplete="off" aria-label="${p.displayName} username">
      <button class="primary" type="submit">Add</button></form>`
        : p.auth.kind === 'api_key'
          ? html`<form method="post" action="/admin/apikey/${p.id}">${csrfField}${labelInput}
      <input type="password" name="key" placeholder="Paste ${p.displayName} key" required autocomplete="off" aria-label="${p.displayName} key">
      <button class="primary" type="submit">Add</button></form>`
          : canOAuth
            ? html`<form method="post" action="/admin/connect/${p.id}">${csrfField}${labelInput}
      <button class="primary" type="submit">Connect</button></form>`
            : html`<p class="hint">${p.displayName} needs a one-time setup first. <a href="/admin/guide/${p.id}">Open the setup guide</a></p>`;
    return html`<section class="group">
  <div class="group-head"><span class="logo" style="background:${color}">${letter}</span><h2>${p.displayName}</h2>
    <span class="count">${mine.length}</span>
    <a class="guide-link" href="/admin/guide/${p.id}">Setup guide →</a></div>
  <div class="panel list">
    ${mine.length ? mine.map(row) : html`<div class="empty">No ${p.displayName} accounts yet.</div>`}
    <div class="add">${add}</div>
  </div>
</section>`;
  };
  return layout(
    'Accounts',
    html`${msg ? html`<div class="flash ${bad ? 'bad' : ''}" role="status">${msg}</div>` : ''}
${await waitingFor(env, csrf, '/admin')}<div class="page-head"><h1>Accounts</h1><p>${accounts.length} connected</p></div>
<div class="panel connector"><span>Claude connector URL</span><code>${env.config.PUBLIC_URL}/mcp</code></div>
${PROVIDERS.map(app)}
<div class="group">
  <div class="group-head"><h2>Claude sign-ins</h2></div>
  <div class="panel danger-zone">
    <span>Signs Claude out everywhere. Claude asks you to sign in again next time.</span>
    <form method="post" action="/admin/revoke-sessions">${csrfField}<button class="danger" type="submit">Revoke all sessions</button></form>
  </div>
</div>`,
    adminNav('accounts', csrf),
  );
}

async function settingsPage(
  env: Env,
  csrf: string,
  msg?: string,
  bad = false,
  paired?: { name: string; token: string },
) {
  const [mode, waiting, devices, accounts] = await Promise.all([
    repo.getMode(env.db),
    waitingFor(env, csrf, '/admin/settings'),
    repo.listDevices(env.db),
    repo.listAccounts(env.db),
  ]);
  const limits = await Promise.all(
    accounts.flatMap((a) => {
      const p = providerById(a.provider);
      const auth = p?.auth;
      if (!p || auth?.kind !== 'browser') return [];
      return [limitsFor(env, a.id, auth.limits).then((l) => ({ a, l, app: p.displayName }))];
    }),
  );
  const num = (name: string, value: number, label: string) =>
    html`<input type="number" name="${name}" value="${value}" min="0" aria-label="${label}" class="num-in">`;
  const csrfField = html`<input type="hidden" name="csrf" value="${csrf}">`;
  const when = (ms: number | null) =>
    ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : 'never';
  return layout(
    'Settings',
    html`${msg ? html`<div class="flash ${bad ? 'bad' : ''}" role="status">${msg}</div>` : ''}
${waiting}<div class="page-head"><h1>Settings</h1><p>The same settings as the Switchboard menu-bar app</p></div>
<section class="group">
  <div class="group-head"><h2>Mode</h2></div>
  <form class="panel modes" method="post" action="/admin/mode">${csrfField}
    ${repo.MODES.map(
      (m) => html`<label><input type="radio" name="mode" value="${m}" ${m === mode ? raw('checked') : ''}>
      <div><b>${MODE_TEXT[m][0]}</b><span>${MODE_TEXT[m][1]}</span></div></label>`,
    )}
    <div><button class="primary" type="submit">Save mode</button></div>
  </form>
</section>
${
  limits.length
    ? html`<section class="group">
  <div class="group-head"><h2>Instagram and LinkedIn limits</h2></div>
  <p class="muted">Recommended limits, not walls. Actions are spaced out automatically; Claude asks before going over a cap, and you can push through at the risk of the site limiting the account.</p>
  <div class="panel list">
    ${limits.map(
      ({
        a,
        l,
        app,
      }) => html`<details class="limits"><summary class="row"><span class="name">${a.label}</span><span class="sub">${app} · ${a.display_name}</span></summary>
      <form method="post" action="/admin/limits/${a.id}">${csrfField}
        <table><tr><th>Action</th><th>Per day</th><th>Gap, min</th><th>Gap, max (minutes)</th></tr>
        ${Object.entries(l.actions).map(
          ([
            op,
            x,
          ]) => html`<tr><td>${ACTION_NAMES[op] ?? op}</td><td>${num(`${op}.perDay`, x.perDay, `${ACTION_NAMES[op]} per day`)}</td>
          <td>${num(`${op}.gapMin`, x.gapMin, `${ACTION_NAMES[op]} shortest gap`)}</td><td>${num(`${op}.gapMax`, x.gapMax, `${ACTION_NAMES[op]} longest gap`)}</td></tr>`,
        )}
        <tr><td>Active hours</td><td>${num('hours.start', l.hours[0], 'Start hour')}</td><td>${num('hours.end', l.hours[1], 'End hour')}</td><td class="muted">your Mac's time zone</td></tr>
        <tr><td>Pause after a block</td><td>${num('pauseHours', l.pauseHours, 'Pause hours')}</td><td class="muted" colspan="2">hours</td></tr>
        </table>
        <div class="actions"><button class="primary" type="submit">Save</button><button class="ghost" type="submit" name="reset" value="1">Reset to recommended</button></div>
      </form></details>`,
    )}
  </div>
</section>`
    : ''
}
<section class="group">
  <div class="group-head"><h2>Paired Macs</h2><span class="count">${devices.length}</span></div>
  <div class="panel list">
    ${
      paired
        ? html`<div class="approval"><b>Paste this key into the Switchboard menu-bar app on "${paired.name}". It is shown only once.</b><div class="secret">${paired.token}</div></div>`
        : ''
    }
    ${devices.map(
      (
        d,
      ) => html`<div class="row"><span class="name">${d.name}</span><span class="sub">Last seen ${when(d.last_seen_at)} UTC</span>
      <div class="actions"><form method="post" action="/admin/devices/${d.token_hash}/remove">${csrfField}<button class="ghost" type="submit">Unpair</button></form></div></div>`,
    )}
    <div class="add"><form method="post" action="/admin/devices">${csrfField}
      <input type="text" name="name" placeholder="Name, e.g. MacBook" maxlength="40" autocomplete="off" aria-label="Mac name">
      <button class="primary" type="submit">Pair a Mac</button></form></div>
  </div>
</section>`,
    adminNav('settings', csrf),
  );
}
