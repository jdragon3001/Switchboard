// A small stand-in for the Worker's /agent API (see mac/CONTRACT.md). Used by the tests, and runnable
// by hand to try the menu-bar app: `node dev/fake-server.ts [port]` prints a base URL and token.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeJob {
  id: string;
  account_id: string;
  username: string;
  op: string;
  args: Record<string, unknown>;
}

export interface Fake {
  url: string;
  token: string;
  server: Server;
  mode: string;
  accounts: Record<string, unknown>[];
  approvals: Record<string, unknown>[];
  decisions: Record<string, string>;
  results: Map<string, Record<string, unknown>>;
  statuses: { account_id: string; status: string }[];
  // Every media or image request: whether it carried the device token. Polls: the tz each sent.
  fetched: { path: string; bearer: boolean }[];
  tzs: string[];
  enqueue(job: FakeJob): void;
  waitForResult(id: string, ms?: number): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

const body = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString();
  return s ? JSON.parse(s) : {};
};

export async function startFake(port = 0, token = `sbd_${'x'.repeat(43)}`): Promise<Fake> {
  const queue: FakeJob[] = [];
  const waiters: (() => void)[] = [];
  const resultWaiters = new Map<string, () => void>();
  const fake = {
    token,
    mode: 'auto',
    accounts: [
      { id: 'def', app: 'Instagram', provider: 'instagram', label: 'Main', name: '@main', username: 'main', status: 'active' },
    ] as Record<string, unknown>[],
    approvals: [] as Record<string, unknown>[],
    decisions: {} as Record<string, string>,
    results: new Map<string, Record<string, unknown>>(),
    statuses: [] as { account_id: string; status: string }[],
    fetched: [] as { path: string; bearer: boolean }[],
    tzs: [] as string[],
  } as Fake;

  fake.enqueue = (job) => {
    queue.push(job);
    waiters.splice(0).forEach((w) => w());
  };
  fake.waitForResult = (id, ms = 5000) =>
    new Promise((resolve, reject) => {
      const done = () => (fake.results.has(id) ? resolve(fake.results.get(id) as Record<string, unknown>) : undefined);
      if (fake.results.has(id)) return done();
      const t = setTimeout(() => reject(new Error(`no result for ${id}`)), ms);
      resultWaiters.set(id, () => { clearTimeout(t); done(); });
    });

  fake.server = createServer(async (req, res) => {
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/img.png' || u.pathname === '/clip.mp4') {
      fake.fetched.push({ path: u.pathname, bearer: !!req.headers.authorization });
      if (u.pathname === '/clip.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        return void res.end(Buffer.from('000000186674797069736f6d', 'hex'));
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      return void res.end(Buffer.from('89504e470d0a1a0a', 'hex'));
    }
    if (req.headers.authorization !== `Bearer ${fake.token}`) return send(401, { error: 'unauthorized' });
    const path = u.pathname;
    let mm = path.match(/^\/agent\/media\/([^/]+)$/);
    if (req.method === 'GET' && mm) {
      fake.fetched.push({ path, bearer: true });
      res.writeHead(200, { 'content-type': mm[1].endsWith('v') ? 'video/mp4' : 'image/png' });
      return void res.end(Buffer.from('89504e470d0a1a0a', 'hex'));
    }
    if (req.method === 'GET' && path === '/agent/state') {
      return send(200, { mode: fake.mode, admin_url: `${fake.url}/admin`, accounts: fake.accounts, approvals: fake.approvals });
    }
    if (req.method === 'POST' && path === '/agent/mode') {
      const b = await body(req);
      if (!['auto', 'ask', 'read_only'].includes(b.mode)) return send(400, { error: 'bad mode' });
      fake.mode = b.mode;
      return send(200, { mode: fake.mode });
    }
    let m = path.match(/^\/agent\/approvals\/([^/]+)$/);
    if (req.method === 'POST' && m) {
      const b = await body(req);
      fake.decisions[m[1]] = b.decision;
      fake.approvals = fake.approvals.filter((a) => a.id !== m?.[1]);
      return send(200, { status: b.decision === 'approve' ? 'approved' : 'denied' });
    }
    if (req.method === 'GET' && path === '/agent/jobs') {
      fake.tzs.push(u.searchParams.get('tz') ?? '');
      const wait = Math.min(Number(u.searchParams.get('wait') ?? 0), 25);
      let gone = false;
      if (!queue.length && wait > 0) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, wait * 1000);
          const w = () => { clearTimeout(t); r(); };
          waiters.push(w);
          res.on('close', () => { gone = true; waiters.splice(waiters.indexOf(w) >>> 0, 1); w(); });
        });
      }
      // A caller that hung up must not take a job it can no longer receive.
      if (gone) return;
      return send(200, { job: queue.shift() ?? null });
    }
    m = path.match(/^\/agent\/jobs\/([^/]+)$/);
    if (req.method === 'POST' && m) {
      fake.results.set(m[1], await body(req));
      resultWaiters.get(m[1])?.();
      return send(200, { ok: true });
    }
    m = path.match(/^\/agent\/instagram\/([^/]+)\/status$/);
    if (req.method === 'POST' && m) {
      const b = await body(req);
      fake.statuses.push({ account_id: m[1], status: b.status });
      const acct = fake.accounts.find((a) => a.id === m?.[1]);
      if (acct) acct.status = b.status;
      return send(200, { ok: true });
    }
    send(404, { error: 'not found' });
  });
  await new Promise<void>((r) => fake.server.listen(port, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  fake.close = () =>
    new Promise((r) => {
      fake.server.closeAllConnections();
      fake.server.close(() => r());
    });
  return fake;
}

if (import.meta.main) {
  const fake = await startFake(Number(process.argv[2] ?? 8799), 'sbd_fake_token_for_local_testing_only_0123456789');
  fake.approvals.push({
    id: 'ap_demo1', created_at: Date.now(), expires_at: Date.now() + 600_000,
    app: 'Google', account: 'Foundry', account_name: 'jack@example.com',
    action: 'Send an email', summary: 'To dana@example.com · Subject: Hello',
    details: 'Sends an email from jack@example.com to dana@example.com.\nSubject: Hello',
  });
  fake.accounts.push({ id: 'abc', app: 'Google', provider: 'google', label: 'Foundry', name: 'jack@example.com', status: 'active' });
  // An op the agent does not know: it answers without opening Chrome, so it proves the loop end to end.
  fake.enqueue({ id: 'jb_demo', account_id: 'def', username: 'main', op: 'noop', args: {} });
  fake.server.on('request', (req) => console.log(`${req.method} ${(req.url ?? '').split('?')[0]}`));
  setInterval(() => {
    if (fake.results.has('jb_demo')) { console.log('jb_demo result', JSON.stringify(fake.results.get('jb_demo'))); fake.results.delete('jb_demo'); }
  }, 500).unref();
  console.log(`fake Switchboard at ${fake.url}\ntoken ${fake.token}`);
}
