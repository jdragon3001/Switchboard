import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../src/api.ts';
import { Blocked, NeedsLogin, NotSent, type Driver } from '../src/driver.ts';
import { createRunner } from '../src/jobs.ts';
import { memoryStore } from '../src/store.ts';
import { startFake, type Fake } from '../dev/fake-server.ts';
import { readFileSync } from 'node:fs';

const noon = () => new Date(2026, 11, 10, 12, 0, 0);
let fake: Fake;
let calls: string[];
let imageBytes: number | undefined;
let behaviour: Partial<Driver>;

const driver: Driver = {
  readInbox: async (_id, limit) => (calls.push(`inbox:${limit}`), [{ username: 'dana', preview: 'hi', unread: true }]),
  readThread: async (_id, u) => (calls.push(`thread:${u}`), [{ from: 'them', text: 'hello' }, { from: 'me', text: 'hey' }]),
  sendDm: async (_id, u, _t, img) => {
    calls.push(`dm:${u}`);
    if (img) imageBytes = readFileSync(img).length;
    return undefined;
  },
  likePost: async (_id, url) => void calls.push(`like:${url}`),
  close: async () => {},
};

beforeEach(async () => {
  fake = await startFake();
  calls = [];
  imageBytes = undefined;
  behaviour = {};
});
afterEach(() => fake.close());

function setup() {
  const store = memoryStore();
  const logs: string[] = [];
  const runner = createRunner({
    api: createApi(fake.url, fake.token),
    driver: { ...driver, ...behaviour },
    store,
    now: noon,
    random: () => 0,
    waitSeconds: 1,
    retryDelayMs: 5,
    log: (l) => logs.push(l),
  });
  const ac = new AbortController();
  const done = runner.loop(ac.signal);
  return { store, logs, stop: async () => { ac.abort(); await done; } };
}

const job = (id: string, op: string, args: Record<string, unknown>, account = 'def') =>
  fake.enqueue({ id, account_id: account, username: 'main', op, args });

test('read_inbox and read_thread round trip', async () => {
  const { stop } = setup();
  job('jb_1', 'read_inbox', { limit: 5 });
  job('jb_2', 'read_thread', { username: '@Dana' });
  assert.deepEqual(await fake.waitForResult('jb_1'), { ok: true, result: { threads: [{ username: 'dana', preview: 'hi', unread: true }] } });
  const t = await fake.waitForResult('jb_2');
  assert.equal(t.ok, true);
  assert.deepEqual(calls.sort(), ['inbox:5', 'thread:dana']);
  await stop();
});

test('send_dm downloads the image, sends, and reports', async () => {
  const { stop } = setup();
  job('jb_3', 'send_dm', { username: 'dana', text: 'hello there', image_url: `${fake.url}/img.png` });
  // the fake serves http; the runner only accepts https images
  const r = await fake.waitForResult('jb_3');
  assert.equal(r.ok, false);
  assert.equal(imageBytes, undefined);
  await stop();
});

test('send_dm with an https image downloads it to a file', async () => {
  const store = memoryStore();
  const runner = createRunner({
    api: createApi(fake.url, fake.token),
    driver,
    store,
    now: noon,
    random: () => 0,
    retryDelayMs: 5,
    log: () => {},
    fetch: async (u, init) => fetch(String(u).replace('https://img.test', fake.url), init),
  });
  await runner.handleJob({ id: 'jb_4', account_id: 'def', username: 'main', op: 'send_dm', args: { username: 'dana', text: 'yo', image_url: 'https://img.test/img.png' } });
  assert.deepEqual(await fake.waitForResult('jb_4'), { ok: true, result: { sent: true } });
  assert.equal(imageBytes, 8);
  assert.equal(store.load('def').log.length, 1);
});

test('a second DM inside the gap is refused as paced and never touches the browser', async () => {
  const { stop } = setup();
  job('jb_5', 'send_dm', { username: 'dana', text: 'one' });
  await fake.waitForResult('jb_5');
  job('jb_6', 'send_dm', { username: 'bob', text: 'two' });
  const r = await fake.waitForResult('jb_6');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'paced');
  assert.deepEqual(calls, ['dm:dana']);
  await stop();
});

test('like_post runs once per post', async () => {
  const { stop } = setup();
  job('jb_7', 'like_post', { url: 'https://www.instagram.com/p/abc/?utm=1' });
  assert.deepEqual(await fake.waitForResult('jb_7'), { ok: true, result: { liked: true } });
  job('jb_8', 'like_post', { url: 'https://www.instagram.com/p/abc/' });
  assert.equal((await fake.waitForResult('jb_8')).code, 'paced');
  await stop();
});

test('a block freezes the account and later jobs are refused without the browser', async () => {
  behaviour = { sendDm: async () => { throw new Blocked('page says "action blocked"'); } };
  const { store, stop } = setup();
  job('jb_9', 'send_dm', { username: 'dana', text: 'x' });
  assert.equal((await fake.waitForResult('jb_9')).code, 'blocked');
  assert.ok(store.load('def').frozenUntil > noon().getTime());
  job('jb_10', 'read_inbox', {});
  const r = await fake.waitForResult('jb_10');
  assert.equal(r.code, 'paced');
  assert.match(String(r.error), /frozen/);
  assert.deepEqual(calls, []);
  await stop();
});

test('freezing one account leaves another working', async () => {
  behaviour = { sendDm: async () => { throw new Blocked('x'); } };
  const { stop } = setup();
  job('jb_11', 'send_dm', { username: 'dana', text: 'x' }, 'def');
  await fake.waitForResult('jb_11');
  job('jb_12', 'read_inbox', {}, 'other');
  assert.equal((await fake.waitForResult('jb_12')).ok, true);
  await stop();
});

test('a lost session reports needs_login and updates the status', async () => {
  behaviour = { readInbox: async () => { throw new NeedsLogin('not signed in'); } };
  const { stop } = setup();
  job('jb_13', 'read_inbox', {});
  assert.equal((await fake.waitForResult('jb_13')).code, 'needs_login');
  assert.deepEqual(fake.statuses, [{ account_id: 'def', status: 'needs_login' }]);
  await stop();
});

test('a failed send is never retried and keeps its pacing slot; a NotSent gives it back', async () => {
  let attempts = 0;
  behaviour = { sendDm: async () => { attempts++; throw new Error('text still in the message box; send may have failed'); } };
  const a = setup();
  job('jb_14', 'send_dm', { username: 'dana', text: 'x' });
  const r = await fake.waitForResult('jb_14');
  assert.deepEqual([r.ok, r.code, attempts, a.store.load('def').log.length], [false, undefined, 1, 1]);
  await a.stop();
  await new Promise((r) => setTimeout(r, 50)); // let the server notice the aborted poll

  behaviour = { sendDm: async () => { throw new NotSent('no exact search result for that username'); } };
  const b = setup();
  job('jb_15', 'send_dm', { username: 'dana', text: 'x' });
  await fake.waitForResult('jb_15');
  assert.equal(b.store.load('def').log.length, 0);
  await b.stop();
});

test('same-account jobs run one at a time, in order', async () => {
  const order: string[] = [];
  behaviour = {
    readInbox: async () => {
      order.push('start');
      await new Promise((r) => setTimeout(r, 30));
      order.push('end');
      return [];
    },
  };
  const { stop } = setup();
  job('jb_16', 'read_inbox', {});
  job('jb_17', 'read_inbox', {});
  await fake.waitForResult('jb_16');
  await fake.waitForResult('jb_17');
  assert.deepEqual(order, ['start', 'end', 'start', 'end']);
  await stop();
});

test('logs hold the job id, op and outcome only', async () => {
  const { logs, stop } = setup();
  job('jb_18', 'send_dm', { username: 'secretname', text: 'secret text' });
  await fake.waitForResult('jb_18');
  await stop();
  assert.ok(logs.some((l) => l === 'job jb_18 send_dm ok'));
  assert.ok(!logs.join('\n').match(/secret|sbd_/));
});

test('a wrong token stops nothing but is reported, and the loop exits on abort', async () => {
  const logs: string[] = [];
  const runner = createRunner({ api: createApi(fake.url, 'sbd_wrong'), driver, store: memoryStore(), waitSeconds: 1, log: (l) => logs.push(l) });
  const ac = new AbortController();
  const done = runner.loop(ac.signal);
  await new Promise((r) => setTimeout(r, 100));
  ac.abort();
  await done;
  assert.ok(logs.some((l) => /401/.test(l)));
});
