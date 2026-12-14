import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '../src/crypto.ts';
import * as repo from '../src/db.ts';
import { callTool, listTools } from '../src/mcp.ts';
import { GOOGLE_API_SCOPES } from '../src/providers/google/index.ts';
import { LINKEDIN_LIMITS, limitsFor } from '../src/providers/limits.ts';
import { csrfFrom, form, json, login, setup } from './helpers.ts';

type Ctx = Awaited<ReturnType<typeof setup>>;

const TOKEN = `sbd_${'a'.repeat(43)}`;

async function pair(ctx: Ctx) {
  await repo.saveDevice(ctx.env.db, await sha256(TOKEN), 'Test Mac');
}

const agent = (ctx: Ctx, path: string, body?: unknown) =>
  ctx.request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const sendRoute = async (req: Request) => {
  const u = new URL(req.url);
  if (u.pathname.endsWith('/messages/send')) return json({ id: 's1', threadId: 't1' });
};

async function withGoogle(ctx: Ctx, scopes = GOOGLE_API_SCOPES.join(' ')) {
  await repo.saveAccount(
    ctx.env.db,
    ctx.env.keys,
    {
      id: 'g1',
      provider: 'google',
      label: 'Foundry',
      external_id: 'x',
      display_name: 'jack@foundry.test',
      scopes,
    },
    'oauth2',
    { access_token: 't', refresh_token: 'r', expires_at: Date.now() + 3600_000 },
  );
}

async function until<T>(f: () => Promise<T | undefined>): Promise<T> {
  for (;;) {
    const v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
}

const text = (r: { content: object[] }) => JSON.parse((r.content[0] as { text?: string })?.text ?? '{}');

test('a new install starts in ask mode', async () => {
  const ctx = await setup();
  assert.equal(await repo.getMode(ctx.env.db), 'ask');
});

test('the agent API needs a paired device key', async () => {
  const ctx = await setup();
  assert.equal((await agent(ctx, '/agent/state')).status, 401);
  await pair(ctx);
  const res = await agent(ctx, '/agent/state');
  assert.equal(res.status, 200);
  const s = (await res.json()) as { mode: string; admin_url: string };
  assert.equal(s.mode, 'ask');
  assert.equal(s.admin_url, 'https://sb.example.com/admin');
  assert.ok((await repo.listDevices(ctx.env.db))[0]?.last_seen_at);
});

test('in ask mode a write waits, the Mac approves it, and it runs once', async () => {
  const ctx = await setup([sendRoute]);
  await withGoogle(ctx);
  await pair(ctx);
  const call = callTool(ctx.env, 'gmail_send', {
    account: 'Foundry',
    to: 'dana@x.test',
    subject: 'Hi',
    body: 'Hello',
  });
  await until(() => repo.pendingApprovals(ctx.env.db).then((p) => (p.length ? p : undefined)));
  const state = (await (await agent(ctx, '/agent/state')).json()) as {
    approvals: { id: string; account: string; account_name: string; details: string }[];
  };
  const ap = state.approvals[0];
  assert.equal(ap?.account, 'Foundry');
  assert.equal(ap?.account_name, 'jack@foundry.test');
  assert.match(ap?.details ?? '', /To: dana@x.test/);
  assert.equal(ctx.calls.filter((c) => c.url.endsWith('/messages/send')).length, 0);
  const res = (await (await agent(ctx, `/agent/approvals/${ap?.id}`, { decision: 'approve' })).json()) as {
    status: string;
  };
  assert.equal(res.status, 'approved');
  const r = text(await call);
  assert.equal(r.status, 'approved_and_done');
  assert.equal(r.message_id, 's1');
  assert.equal(ctx.calls.filter((c) => c.url.endsWith('/messages/send')).length, 1);
  const again = (await (await agent(ctx, `/agent/approvals/${ap?.id}`, { decision: 'approve' })).json()) as {
    status: string;
  };
  assert.equal(again.status, 'expired');
});

test('a denied write changes nothing', async () => {
  const ctx = await setup([sendRoute]);
  await withGoogle(ctx);
  const call = callTool(ctx.env, 'gmail_send', { account: 'Foundry', to: 'dana@x.test', body: 'Hello' });
  const pending = await until(() =>
    repo.pendingApprovals(ctx.env.db).then((p) => (p.length ? p : undefined)),
  );
  await repo.decideApproval(ctx.env.db, pending[0]?.id ?? '', 'denied');
  const r = text(await call);
  assert.equal(r.status, 'denied');
  assert.equal(ctx.calls.filter((c) => c.url.endsWith('/messages/send')).length, 0);
});

test('switchboard_check returns the outcome of an approval decided later', async () => {
  const ctx = await setup([sendRoute]);
  await withGoogle(ctx);
  const id = 'ap_test1';
  await repo.createApproval(ctx.env.db, ctx.env.keys, {
    id,
    account_id: 'g1',
    tool: 'gmail_send',
    action: 'Send an email',
    summary: 's',
    details: 'd',
    expires_at: Date.now() + 60_000,
    call: { to: 'dana@x.test', body: 'Hello' },
  });
  await repo.decideApproval(ctx.env.db, id, 'approved');
  const r = text(await callTool(ctx.env, 'switchboard_check', { id }));
  assert.equal(r.status, 'approved_and_done');
  assert.equal(r.account, 'Foundry');
});

test('the Mac takes each job once and reports results; needs_login marks the account', async () => {
  const ctx = await setup();
  await pair(ctx);
  await repo.saveAccountRow(ctx.env.db, {
    id: 'ig1',
    provider: 'instagram',
    label: 'BH main',
    external_id: 'binaryheart',
    display_name: '@binaryheart',
    status: 'active',
    scopes: '',
  });
  await repo.createJob(ctx.env.db, ctx.env.keys, {
    id: 'jb_1',
    account_id: 'ig1',
    op: 'read_inbox',
    args: { limit: 5 },
  });
  const first = (await (await agent(ctx, '/agent/jobs?wait=0')).json()) as {
    job: { id: string; username: string; args: unknown };
  };
  assert.equal(first.job.id, 'jb_1');
  assert.equal(first.job.username, 'binaryheart');
  assert.deepEqual(first.job.args, { limit: 5 });
  assert.deepEqual(await (await agent(ctx, '/agent/jobs?wait=0')).json(), { job: null });
  assert.equal(
    (await agent(ctx, '/agent/jobs/jb_1', { ok: false, error: 'signed out', code: 'needs_login' })).status,
    200,
  );
  assert.equal((await repo.getAccount(ctx.env.db, 'ig1'))?.status, 'needs_login');
  assert.equal((await agent(ctx, '/agent/jobs/jb_1', { ok: true, result: {} })).status, 404);
  await agent(ctx, '/agent/instagram/ig1/status', { status: 'active' });
  assert.equal((await repo.getAccount(ctx.env.db, 'ig1'))?.status, 'active');
});

test('the admin settings page sets the mode, pairs a Mac once, and adds Instagram accounts', async () => {
  const ctx = await setup();
  const cookie = await login(ctx.request);
  const page = await (await ctx.request('/admin/settings', { headers: { cookie } })).text();
  const csrf = csrfFrom(page);
  const post = (path: string, data: Record<string, string>) =>
    ctx.request(path, { ...form({ csrf, ...data }), headers: { ...form({}).headers, cookie } });
  await post('/admin/mode', { mode: 'auto' });
  assert.equal(await repo.getMode(ctx.env.db), 'auto');
  const paired = await (await post('/admin/devices', { name: 'MacBook' })).text();
  const token = /(sbd_[A-Za-z0-9_-]{43})/.exec(paired)?.[1];
  assert.ok(token);
  const res = await ctx.request('/agent/state', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  await post('/admin/browser/instagram', { label: 'Binary Heart main', username: '@BinaryHeart' });
  const [ig] = await repo.listAccounts(ctx.env.db, 'instagram');
  assert.equal(ig?.external_id, 'binaryheart');
  assert.equal(ig?.status, 'needs_login');
  await post('/admin/browser/linkedin', { label: 'Me', username: 'ACoAABcDeFgHiJkLmNoPqRsTuVwXyZ' });
  assert.equal((await repo.listAccounts(ctx.env.db, 'linkedin')).length, 0);
  await post('/admin/browser/linkedin', { label: 'Me', username: 'https://www.linkedin.com/in/Jane-Doe/' });
  const [li] = await repo.listAccounts(ctx.env.db, 'linkedin');
  assert.equal(li?.external_id, 'jane-doe');
  const auth = { Authorization: `Bearer ${token}` };
  const state = await (await ctx.request('/agent/state', { headers: auth })).json();
  assert.equal(
    (state as { accounts: { provider: string; username: string }[] }).accounts.find(
      (a) => a.provider === 'linkedin',
    )?.username,
    'jane-doe',
  );
  await ctx.request(`/agent/accounts/${li?.id}/status`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: '{"status":"active"}',
  });
  assert.equal((await repo.listAccounts(ctx.env.db, 'linkedin'))[0]?.status, 'active');
  // Each app's limits are saved with its own actions.
  await post(`/admin/limits/${li?.id}`, {
    ...Object.fromEntries(
      Object.keys(LINKEDIN_LIMITS.actions).flatMap((op) => [
        [`${op}.perDay`, '7'],
        [`${op}.gapMin`, '1'],
        [`${op}.gapMax`, '2'],
      ]),
    ),
    'hours.start': '9',
    'hours.end': '17',
    pauseHours: '24',
  });
  const saved = await limitsFor(ctx.env, li?.id ?? '', LINKEDIN_LIMITS);
  assert.deepEqual(saved.actions.li_connect, { perDay: 7, gapMin: 1, gapMax: 2 });
});

test('read-only mode hides and refuses drafts too', async () => {
  const ctx = await setup();
  await withGoogle(ctx);
  await repo.setMode(ctx.env.db, 'read_only');
  assert.ok(!(await listTools(ctx.env)).some((t) => (t as { name: string }).name === 'gmail_create_draft'));
  const r = await callTool(ctx.env, 'gmail_create_draft', {
    account: 'Foundry',
    to: 'a@x.test',
    subject: 's',
    body: 'b',
  });
  assert.match((r.content as unknown as { text: string }[])[0]?.text ?? '', /^permission_disabled/);
});

test('a Google account connected with less access is sent to reconnect, before any approval', async () => {
  const ctx = await setup();
  await withGoogle(ctx, 'openid https://www.googleapis.com/auth/gmail.readonly');
  const r = await callTool(ctx.env, 'gmail_send', {
    account: 'Foundry',
    to: 'a@x.test',
    subject: 's',
    body: 'b',
  });
  assert.match(
    (r.content as unknown as { text: string }[])[0]?.text ?? '',
    /^needs_reauth: .*less access.*Reconnect/,
  );
  assert.equal((await repo.pendingApprovals(ctx.env.db)).length, 0);
});

test('a job cut off on the Mac is reported as uncertain, and an empty poll stays under 50 queries', async () => {
  const ctx = await setup();
  await pair(ctx);
  await repo.createJob(ctx.env.db, ctx.env.keys, { id: 'jb_lost', account_id: 'x', op: 'post', args: {} });
  await repo.takeJob(ctx.env.db, ctx.env.keys);
  await ctx.env.db.run('UPDATE jobs SET taken_at = ?', Date.now() - 3600_000);
  const r = await callTool(ctx.env, 'switchboard_check', { id: 'jb_lost' });
  assert.match(
    (r.content as unknown as { text: string }[])[0]?.text ?? '',
    /may or may not have gone through/,
  );

  let queries = 0;
  const { all, run } = ctx.env.db;
  ctx.env.db.all = (...a) => {
    queries++;
    return all.apply(ctx.env.db, a) as never;
  };
  ctx.env.db.run = (...a) => {
    queries++;
    return run.apply(ctx.env.db, a);
  };
  await agent(ctx, '/agent/jobs?wait=5');
  // 5 seconds use at most this many, so the longest poll (25 s) uses about 15.
  assert.ok(queries <= 6, `${queries} queries`);
});

test('an approved change that is still running is never called waiting for approval', async () => {
  const ctx = await setup();
  await withGoogle(ctx);
  await repo.createApproval(ctx.env.db, ctx.env.keys, {
    id: 'ap_run',
    account_id: 'g1',
    tool: 'gmail_send',
    action: 'Send an email',
    summary: 's',
    details: 'd',
    expires_at: Date.now() - 3600_000,
    call: {},
  });
  await ctx.env.db.run("UPDATE approvals SET status = 'running'");
  assert.equal(text(await callTool(ctx.env, 'switchboard_check', { id: 'ap_run' })).status, 'unknown');
});

test('a paired Mac gets an admin session for its own window; nobody else does', async () => {
  const ctx = await setup();
  await pair(ctx);
  assert.equal((await ctx.request('/agent/session', { method: 'POST' })).status, 401);
  const res = await agent(ctx, '/agent/session', {});
  const cookie = res.headers.get('set-cookie') ?? '';
  assert.match(cookie, /^sb_session=.*HttpOnly; Secure/);
  const page = await ctx.request('/admin', { headers: { cookie: cookie.split(';')[0] ?? '' } });
  assert.equal(page.status, 200);
  await repo.deleteDevice(ctx.env.db, await sha256(TOKEN));
  assert.equal((await agent(ctx, '/agent/session', {})).status, 401);
});

test('a Google sign-in started in the Mac app finishes in a browser with no session, once, by its state', async () => {
  const ctx = await setup([
    (req) => {
      if (req.url.startsWith('https://oauth2.googleapis.com/token'))
        return json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 });
      if (req.url.includes('/v1/userinfo')) return json({ sub: '42', email: 'jack@x.test' });
    },
  ]);
  const cookie = await login(ctx.request);
  const csrf = csrfFrom(await (await ctx.request('/admin', { headers: { cookie } })).text());
  const start = await ctx.request('/admin/connect/google', {
    ...form({ csrf, label: 'Work' }),
    headers: { ...form({}).headers, cookie },
  });
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  assert.equal((await ctx.request('/callback/google?code=c&state=wrong')).status, 400);
  assert.equal((await repo.listAccounts(ctx.env.db)).length, 0);
  const res = await ctx.request(`/callback/google?code=c&state=${state}`);
  assert.equal(res.status, 200);
  assert.match(
    await res.text(),
    /Connected Google &quot;Work&quot; \(jack@x\.test\)\. Go back to the Switchboard app/,
  );
  assert.equal((await repo.findAccount(ctx.env.db, 'google', 'Work'))?.status, 'active');
  assert.equal((await ctx.request(`/callback/google?code=c&state=${state}`)).status, 400);
});

test('a waiting change is at the top of every admin page, and deciding it there returns to that page', async () => {
  const ctx = await setup();
  await withGoogle(ctx);
  const call = callTool(ctx.env, 'gmail_send', {
    account: 'Foundry',
    to: 'a@x.test',
    subject: 'Hi there',
    body: 'b',
  });
  while (!(await repo.pendingApprovals(ctx.env.db)).length) await new Promise((r) => setTimeout(r, 20));
  const cookie = await login(ctx.request);
  const page = async (path: string) => (await ctx.request(path, { headers: { Cookie: cookie } })).text();
  for (const path of ['/admin', '/admin/activity', '/admin/settings', '/admin/guide/slack'])
    assert.match(await page(path), /id="waiting"[\s\S]*Send an email[\s\S]*Hi there[\s\S]*<h1>/, path);
  const html = await page('/admin/activity');
  const id = /approvals\/(ap_[^/]+)\/deny/.exec(html)?.[1];
  const decide = (back: string) => {
    const f = form({ csrf: csrfFrom(html), back });
    return ctx.request(`/admin/approvals/${id}/deny`, { ...f, headers: { ...f.headers, Cookie: cookie } });
  };
  assert.match(
    (await decide('/admin/activity')).headers.get('location') ?? '',
    /^\/admin\/activity\?msg=Denied/,
  );
  assert.match((await decide('//evil.test')).headers.get('location') ?? '', /^\/admin\?msg=/);
  await call;
  assert.doesNotMatch(await page('/admin'), /Waiting for you/);
});
