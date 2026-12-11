import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '../src/crypto.ts';
import * as repo from '../src/db.ts';
import { callTool } from '../src/mcp.ts';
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

async function withGoogle(ctx: Ctx) {
  await repo.saveAccount(
    ctx.env.db,
    ctx.env.keys,
    {
      id: 'g1',
      provider: 'google',
      label: 'Foundry',
      external_id: 'x',
      display_name: 'jack@foundry.test',
      scopes: '',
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
  await until(() =>
    repo.pendingApprovals(ctx.env.db).then((p) => (p.length ? p : undefined)),
  );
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
  await post('/admin/instagram', { label: 'Binary Heart main', username: '@BinaryHeart' });
  const [ig] = await repo.listAccounts(ctx.env.db, 'instagram');
  assert.equal(ig?.external_id, 'binaryheart');
  assert.equal(ig?.status, 'needs_login');
});
