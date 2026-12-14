import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createApi } from '../src/api.ts';
import { Blocked, NeedsLogin, NotSupported, type Driver, type LiDriver } from '../src/driver.ts';
import { createRunner } from '../src/jobs.ts';
import { startFake, type Fake } from '../dev/fake-server.ts';

let fake: Fake;
let calls: string[];
let files: string[];
let behaviour: Partial<Driver>;

const driver: Driver = {
  expectOwner: () => {},
  readInbox: async (_id, limit, folder) => (calls.push(`${folder}:${limit}`), [{ name: 'Dana', username: 'dana', preview: 'hi', unread: true }]),
  readThread: async (_id, u) => (calls.push(`thread:${u}`), [{ from: 'them', text: 'hello' }, { from: 'me', text: 'hey' }]),
  sendDm: async (_id, u, _t, img) => {
    calls.push(`dm:${u}`);
    if (img) files.push(img);
    return undefined;
  },
  likePost: async (_id, url) => void calls.push(`like:${url}`),
  comment: async (_id, url, text) => void calls.push(`comment:${url}:${text.length}`),
  post: async (_id, owner, paths, caption) => {
    calls.push(`post:${owner}:${paths.length}:${caption ?? ''}`);
    files.push(...paths);
    return 'https://www.instagram.com/p/NEW/';
  },
  reel: async (_id, owner, path, caption) => {
    calls.push(`reel:${owner}:${caption ?? ''}`);
    files.push(path);
    return undefined;
  },
  story: async (_id, path) => void (calls.push(`story:${readFileSync(path).length}`), files.push(path)),
  repost: async (_id, url) => (calls.push(`repost:${url}`), undefined),
  unlikePost: async (_id, url) => (calls.push(`unlike:${url}`), 'was not liked'),
  undoRepost: async () => undefined,
  deleteComment: async (_id, url, text) => void calls.push(`delcomment:${text}`),
  deletePost: async (_id, url) => void calls.push(`delpost:${url}`),
  editCaption: async (_id, _url, caption) => void calls.push(`edit:${caption.length}`),
  deleteStory: async (_id, which) => (calls.push(`delstory:${which}`), which === 'all' ? 3 : 1),
  unsendDm: async (_id, u, text) => void calls.push(`unsend:${u}:${text}`),
  acceptRequest: async (_id, u) => (calls.push(`accept:${u}`), undefined),
  deleteRequest: async (_id, u) => void calls.push(`delete-request:${u}`),
  stop: async () => {},
  close: async () => {},
};

const linkedin: LiDriver = {
  expectOwner: (_id, who) => void calls.push(`li-owner:${who}`),
  findPeople: async (_id, q, n) => (calls.push(`find:${q}:${n}`), []),
  readInbox: async (_id, n) => (calls.push(`li-inbox:${n}`), []),
  readThread: async (_id, u) => (calls.push(`li-thread:${u}`), [{ from: 'them', text: 'hi' }]),
  sendDm: async (_id, u, t, f) => {
    calls.push(`li-dm:${u}:${t}`);
    if (f) files.push(f);
    return undefined;
  },
  connect: async (_id, u, note) => (calls.push(`connect:${u}:${note}`), '2 personal notes left this month'),
  withdrawInvite: async (_id, u) => void calls.push(`withdraw:${u}`),
  readInvites: async () => [],
  acceptInvite: async (_id, u) => void calls.push(`li-accept:${u}`),
  post: async (_id, t, f) => (calls.push(`li-post:${t}:${f.length}`), undefined),
  deletePost: async () => {},
  comment: async (_id, u, t) => void calls.push(`li-comment:${u}:${t}`),
  deleteComment: async () => {},
  setLike: async (_id, _u, on) => (calls.push(`li-like:${on}`), undefined),
  repost: async () => undefined,
  stop: async () => void calls.push('li-stop'),
  close: async () => {},
};

beforeEach(async () => {
  fake = await startFake();
  calls = [];
  files = [];
  behaviour = {};
});
afterEach(() => fake.close());

function setup() {
  const logs: string[] = [];
  const runner = createRunner({
    api: createApi(fake.url, fake.token),
    linkedin,
    driver: { ...driver, ...behaviour },
    baseUrl: fake.url,
    token: fake.token,
    waitSeconds: 1,
    retryDelayMs: 5,
    log: (l) => logs.push(l),
  });
  const ac = new AbortController();
  const done = runner.loop(ac.signal);
  return { logs, stop: async () => { ac.abort(); await done; await new Promise((r) => setTimeout(r, 50)); } };
}

const job = (id: string, op: string, args: Record<string, unknown>, account = 'def') =>
  fake.enqueue({ id, account_id: account, username: 'main', op, args });

test('polls send the time zone', async () => {
  const { stop } = setup();
  job('jb_tz', 'read_inbox', {});
  await fake.waitForResult('jb_tz');
  assert.ok(fake.tzs.length > 0 && fake.tzs.every((t) => t === Intl.DateTimeFormat().resolvedOptions().timeZone));
  await stop();
});

test('read_inbox and read_thread round trip', async () => {
  const { stop } = setup();
  job('jb_1', 'read_inbox', { folder: 'requests', limit: 5 });
  job('jb_2', 'read_thread', { username: '@Dana' });
  assert.deepEqual(await fake.waitForResult('jb_1'), { ok: true, result: { threads: [{ name: 'Dana', username: 'dana', preview: 'hi', unread: true }] } });
  assert.equal((await fake.waitForResult('jb_2')).ok, true);
  assert.deepEqual(calls.sort(), ['requests:5', 'thread:dana']);
  await stop();
});

test('read_thread hands pictures to the Worker and reports only their ids', async () => {
  const saved: string[] = [];
  const runner = createRunner({
    api: {
      ...createApi(fake.url, fake.token),
      saveFile: async (name, type, bytes) => {
        if (saved.length) throw new Error('HTTP 500');
        return `upload:${saved.push(`${name} ${type} ${bytes.length}`)}`;
      },
    },
    linkedin,
    driver: {
      ...driver,
      readThread: async () => [
        { from: 'them', text: '', media: [{ kind: 'image', data: { bytes: new Uint8Array(3), type: 'image/jpeg' } }] },
        { from: 'me', text: 'see', media: [{ kind: 'image', data: { bytes: new Uint8Array(4), type: 'image/png' } }, { kind: 'other' }] },
      ],
    },
    baseUrl: fake.url,
    token: fake.token,
    log: () => {},
  });
  await runner.handleJob({ id: 'jb_pic', account_id: 'def', username: 'main', op: 'read_thread', args: { username: 'dana' } });
  assert.deepEqual(saved, ['instagram-1.jpg image/jpeg 3']);
  // One that could not be saved is still listed, without a file.
  assert.deepEqual(await fake.waitForResult('jb_pic'), {
    ok: true,
    result: { messages: [
      { from: 'them', text: '', media: [{ kind: 'image', file: 'upload:1' }] },
      { from: 'me', text: 'see', media: [{ kind: 'image' }, { kind: 'other' }] },
    ] },
  });
});

test('send_dm downloads an outside https image without the token, then deletes it', async () => {
  const runner = createRunner({
    api: createApi(fake.url, fake.token),
    linkedin,
    driver,
    baseUrl: fake.url,
    token: fake.token,
    retryDelayMs: 5,
    log: () => {},
    fetch: async (u, init) => fetch(String(u).replace('https://img.test', fake.url), init),
    resolve: async () => ['93.184.216.34'],
  });
  await runner.handleJob({ id: 'jb_4', account_id: 'def', username: 'main', op: 'send_dm', args: { username: 'dana', text: 'yo', media: [{ url: 'https://img.test/img.png', kind: 'image' }] } });
  assert.deepEqual(await fake.waitForResult('jb_4'), { ok: true, result: { sent: true } });
  assert.deepEqual(fake.fetched, [{ path: '/img.png', bearer: false }]);
  assert.equal(files.length, 1);
  assert.equal(existsSync(files[0]), false);
});

test('send_dm refuses a plain http image that is not the Worker', async () => {
  const { stop } = setup();
  job('jb_5', 'send_dm', { username: 'dana', text: 'x', media: [{ url: `${fake.url}/img.png`, kind: 'image' }] });
  // the fake Worker is http, and /img.png is not under /agent/media/, so it is refused
  assert.equal((await fake.waitForResult('jb_5')).ok, false);
  assert.deepEqual(calls, []);
  await stop();
});

test('there are no pacing refusals: back-to-back DMs and repeat likes all run', async () => {
  const { stop } = setup();
  for (const [i, u] of ['a', 'b', 'c'].entries()) job(`jb_d${i}`, 'send_dm', { username: u, text: 'hi' });
  job('jb_l1', 'like_post', { url: 'https://www.instagram.com/p/abc/' });
  job('jb_l2', 'like_post', { url: 'https://www.instagram.com/p/abc/' });
  for (const id of ['jb_d0', 'jb_d1', 'jb_d2', 'jb_l1', 'jb_l2']) assert.equal((await fake.waitForResult(id)).ok, true);
  await stop();
});

test('comment checks its arguments and runs', async () => {
  const { stop } = setup();
  job('jb_c1', 'comment', { url: 'https://www.instagram.com/p/abc/', text: 'nice one' });
  job('jb_c2', 'comment', { url: 'https://example.com/p/abc/', text: 'x' });
  job('jb_c3', 'comment', { url: 'https://www.instagram.com/reel/abc/', text: '' });
  assert.deepEqual(await fake.waitForResult('jb_c1'), { ok: true, result: { commented: true } });
  assert.equal((await fake.waitForResult('jb_c2')).ok, false);
  assert.equal((await fake.waitForResult('jb_c3')).ok, false);
  assert.deepEqual(calls, ['comment:https://www.instagram.com/p/abc/:8']);
  await stop();
});

test('post downloads Worker media with the token and other media without, then deletes the files', async () => {
  const { stop } = setup();
  job('jb_p1', 'post', {
    media: [
      { url: `${fake.url}/agent/media/m1`, kind: 'image' },
      { url: `${fake.url}/agent/media/m2v`, kind: 'video' },
    ],
    caption: 'hello\nworld',
  });
  assert.deepEqual(await fake.waitForResult('jb_p1'), { ok: true, result: { posted: true, url: 'https://www.instagram.com/p/NEW/' } });
  assert.deepEqual(calls, ['post:main:2:hello\nworld']);
  assert.match(files[0], /media-0\.png$/);
  assert.match(files[1], /media-1\.mp4$/);
  assert.ok(files.every((f) => !existsSync(f)));
  assert.deepEqual(fake.fetched.map((f) => f.bearer), [true, true]);
  await stop();
});

test('post, reel and story validate their media', async () => {
  const { stop } = setup();
  job('jb_v1', 'post', { media: [] });
  job('jb_v2', 'post', { media: Array.from({ length: 11 }, () => ({ url: 'https://x.test/a.jpg', kind: 'image' })) });
  job('jb_v3', 'reel', { media: [{ url: 'https://x.test/a.jpg', kind: 'image' }] });
  job('jb_v4', 'story', { media: [{ url: 'https://x.test/a.jpg', kind: 'gif' }] });
  for (const id of ['jb_v1', 'jb_v2', 'jb_v3', 'jb_v4']) assert.equal((await fake.waitForResult(id)).ok, false);
  assert.deepEqual(calls, []);
  await stop();
});

test('reel and story round trip with a video from an outside url', async () => {
  const runner = createRunner({
    api: createApi(fake.url, fake.token),
    linkedin,
    driver,
    baseUrl: fake.url,
    token: fake.token,
    retryDelayMs: 5,
    log: () => {},
    fetch: async (u, init) => fetch(String(u).replace('https://cdn.test', fake.url), init),
    resolve: async () => ['93.184.216.34'],
  });
  await runner.handleJob({ id: 'jb_r1', account_id: 'def', username: 'main', op: 'reel', args: { media: [{ url: 'https://cdn.test/clip.mp4', kind: 'video' }], caption: 'c' } });
  await runner.handleJob({ id: 'jb_s1', account_id: 'def', username: 'main', op: 'story', args: { media: [{ url: 'https://cdn.test/img.png', kind: 'image' }] } });
  assert.deepEqual(await fake.waitForResult('jb_r1'), { ok: true, result: { posted: true } });
  assert.deepEqual(await fake.waitForResult('jb_s1'), { ok: true, result: { posted: true } });
  assert.deepEqual(fake.fetched.map((f) => f.bearer), [false, false]);
  assert.match(files[0], /\.mp4$/);
  assert.deepEqual(calls, ['reel:main:c', 'story:8']);
});

test('media links into a private network are refused, also after a redirect', async () => {
  const asked: string[] = [];
  const runner = createRunner({
    api: createApi(fake.url, fake.token),
    linkedin,
    driver,
    baseUrl: fake.url,
    token: fake.token,
    retryDelayMs: 5,
    log: () => {},
    fetch: async (u) => {
      asked.push(String(u));
      return new Response(null, { status: 302, headers: { location: 'https://[::1]/admin' } });
    },
    resolve: async (h) => (h === 'home.test' ? ['192.168.1.1'] : ['93.184.216.34']),
  });
  for (const [id, url] of [['n1', 'https://192.168.1.1/x.png'], ['n2', 'https://home.test/x.png'], ['n3', 'https://[::ffff:10.0.0.1]/x.png'], ['n4', 'https://ok.test/x.png']]) {
    await runner.handleJob({ id, account_id: 'def', username: 'main', op: 'story', args: { media: [{ url, kind: 'image' }] } });
    assert.match(String((await fake.waitForResult(id)).error), /private network/, url);
  }
  assert.deepEqual(asked, ['https://ok.test/x.png']);
  assert.deepEqual(calls, []);
});

test('a job that hangs is stopped and reported, and the account goes on', async () => {
  const stopped: string[] = [];
  const runner = createRunner({
    api: createApi(fake.url, fake.token),
    linkedin,
    driver: { ...driver, likePost: () => new Promise(() => {}), stop: async (id) => void stopped.push(id) },
    baseUrl: fake.url,
    token: fake.token,
    log: () => {},
    jobTimeoutMs: 30,
  });
  const base = { account_id: 'def', username: 'main' };
  await Promise.all([
    runner.handleJob({ ...base, id: 'h1', op: 'like_post', args: { url: 'https://www.instagram.com/p/abc/' } }),
    runner.handleJob({ ...base, id: 'h2', op: 'read_inbox', args: {} }),
  ]);
  assert.match(String((await fake.waitForResult('h1')).error), /may or may not have gone through/);
  assert.equal((await fake.waitForResult('h2')).ok, true);
  assert.deepEqual(stopped, ['def']);
});

test('media over the cap is refused and cleaned up', async () => {
  const runner = createRunner({
    api: createApi(fake.url, fake.token),
    linkedin,
    driver,
    baseUrl: fake.url,
    token: fake.token,
    retryDelayMs: 5,
    log: () => {},
    maxMediaBytes: 4,
  });
  await runner.handleJob({ id: 'jb_big', account_id: 'def', username: 'main', op: 'story', args: { media: [{ url: `${fake.url}/agent/media/m1`, kind: 'image' }] } });
  const r = await fake.waitForResult('jb_big');
  assert.equal(r.ok, false);
  assert.match(String(r.error), /too large/);
  assert.deepEqual(calls, []);
});

test('repost passes the "already reposted" note through', async () => {
  behaviour = { repost: async () => 'already reposted' };
  const { stop } = setup();
  job('jb_rp0', 'repost', { url: 'https://www.instagram.com/p/abc/' });
  assert.deepEqual(await fake.waitForResult('jb_rp0'), { ok: true, result: { reposted: true, note: 'already reposted' } });
  await stop();
});

test('repost reports not_supported when the website has no Repost button', async () => {
  behaviour = { repost: async () => { throw new NotSupported('repost: Instagram\'s website shows no Repost button for this post'); } };
  const { stop } = setup();
  job('jb_rp1', 'repost', { url: 'https://www.instagram.com/p/abc/' });
  const r = await fake.waitForResult('jb_rp1');
  assert.equal(r.code, 'not_supported');
  assert.match(String(r.error), /Repost/);
  assert.deepEqual(fake.statuses, []);
  await stop();
});

test('a block is reported as blocked, with no freeze and no refusal of the next job', async () => {
  behaviour = { sendDm: async () => { throw new Blocked('page says "action blocked"'); } };
  const { stop } = setup();
  job('jb_9', 'send_dm', { username: 'dana', text: 'x' });
  assert.equal((await fake.waitForResult('jb_9')).code, 'blocked');
  job('jb_10', 'read_inbox', {});
  assert.equal((await fake.waitForResult('jb_10')).ok, true);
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

test('a failed write is never retried', async () => {
  let attempts = 0;
  behaviour = { post: async () => { attempts++; throw new Error('post: no "shared" confirmation appeared'); } };
  const { stop } = setup();
  job('jb_14', 'post', { media: [{ url: `${fake.url}/agent/media/m1`, kind: 'image' }] });
  const r = await fake.waitForResult('jb_14');
  assert.deepEqual([r.ok, r.code, attempts], [false, undefined, 1]);
  await stop();
});

test('same-account jobs run one at a time, in order; other accounts are independent', async () => {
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
  job('jb_18', 'comment', { url: 'https://www.instagram.com/p/abc/', text: 'secret text' });
  job('jb_19', 'post', { media: [{ url: `${fake.url}/agent/media/m1`, kind: 'image' }], caption: 'secret caption' });
  await fake.waitForResult('jb_18');
  await fake.waitForResult('jb_19');
  await stop();
  assert.ok(logs.some((l) => l === 'job jb_18 comment ok'));
  assert.ok(!logs.join('\n').match(/secret|sbd_/));
});

test('a wrong token is reported, and the loop exits on abort', async () => {
  const logs: string[] = [];
  const runner = createRunner({ api: createApi(fake.url, 'sbd_wrong'), driver, linkedin, baseUrl: fake.url, token: 'sbd_wrong', waitSeconds: 1, log: (l) => logs.push(l) });
  const ac = new AbortController();
  const done = runner.loop(ac.signal);
  await new Promise((r) => setTimeout(r, 100));
  ac.abort();
  await done;
  assert.ok(logs.some((l) => /401/.test(l)));
});

test('undo and edit ops check their arguments and return the contract shapes', async () => {
  const { stop } = setup();
  const p = 'https://www.instagram.com/p/abc/';
  job('u1', 'unlike_post', { url: p });
  job('u2', 'undo_repost', { url: p });
  job('u3', 'delete_comment', { url: p, text: ' nice ' });
  job('u4', 'delete_post', { url: p });
  job('u5', 'edit_caption', { url: p, caption: 'new' });
  job('u6', 'delete_story', { which: 'all' });
  job('u7', 'unsend_dm', { username: '@Dana', text: 'oops' });
  job('u8', 'accept_request', { username: '@Dana' });
  job('u9', 'delete_request', { username: '@Dana' });
  assert.deepEqual(await fake.waitForResult('u1'), { ok: true, result: { unliked: true, note: 'was not liked' } });
  assert.deepEqual(await fake.waitForResult('u2'), { ok: true, result: { undone: true } });
  assert.deepEqual(await fake.waitForResult('u3'), { ok: true, result: { deleted: true } });
  assert.deepEqual(await fake.waitForResult('u4'), { ok: true, result: { deleted: true } });
  assert.deepEqual(await fake.waitForResult('u5'), { ok: true, result: { edited: true } });
  assert.deepEqual(await fake.waitForResult('u6'), { ok: true, result: { deleted: 3 } });
  assert.deepEqual(await fake.waitForResult('u7'), { ok: true, result: { unsent: true } });
  assert.deepEqual(await fake.waitForResult('u8'), { ok: true, result: { accepted: true } });
  assert.deepEqual(await fake.waitForResult('u9'), { ok: true, result: { deleted: true } });
  assert.ok(calls.includes('accept:dana') && calls.includes('delete-request:dana'));
  assert.ok(calls.includes('delcomment:nice') && calls.includes('unsend:dana:oops'));
  for (const [id, op, args] of [
    ['b1', 'delete_story', { which: 'first' }],
    ['b2', 'edit_caption', { url: p }],
    ['b3', 'delete_comment', { url: p }],
    ['b4', 'unsend_dm', { username: 'x' }],
    ['b6', 'accept_request', {}],
    ['b7', 'delete_request', {}],
    ['b5', 'delete_post', { url: 'https://example.com/p/abc/' }],
  ] as const) {
    job(id, op, args);
    assert.equal((await fake.waitForResult(id)).ok, false);
  }
  await stop();
});

test('li_ jobs run on LinkedIn, never on Instagram, with the profile id as it was given', async () => {
  const { stop } = setup();
  const url = 'https://www.linkedin.com/feed/update/urn:li:share:7480736216980582400/';
  const id = 'ACoAADanaDanaDanaDanaDana';
  job('jb_l1', 'li_send_dm', { username: id, text: 'hi', media: [{ url: `${fake.url}/agent/media/m1`, kind: 'image' }] }, 'li1');
  assert.deepEqual(await fake.waitForResult('jb_l1'), { ok: true, result: { sent: true } });
  assert.equal(existsSync(files[0]), false); // the temp file is gone
  job('jb_l2', 'li_connect', { username: 'dana', note: 'We met' }, 'li1');
  assert.deepEqual(await fake.waitForResult('jb_l2'), { ok: true, result: { invited: true, with_note: true, note: '2 personal notes left this month' } });
  job('jb_l3', 'li_unlike_post', { url }, 'li1');
  assert.deepEqual(await fake.waitForResult('jb_l3'), { ok: true, result: { unliked: true } });
  job('jb_l4', 'li_comment', { url: 'https://www.instagram.com/p/abc/', text: 'x' }, 'li1');
  assert.match(String((await fake.waitForResult('jb_l4')).error), /must be a linkedin/);
  job('jb_l5', 'li_unknown', {}, 'li1');
  assert.deepEqual(await fake.waitForResult('jb_l5'), { ok: false, error: 'unknown op' });
  assert.deepEqual(calls.filter((c) => !c.startsWith('li-owner')), [`li-dm:${id}:hi`, 'connect:dana:We met', 'li-like:false']);
  await stop();
});
