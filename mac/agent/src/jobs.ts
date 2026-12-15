// Takes jobs from the Worker, runs each on its account's browser, posts the result.
// One action at a time per account. The Worker owns limits and pacing, so every job runs straight away;
// the Mac only detects blocks. A failed write is never retried: a half-done post or message retried
// would be a duplicate.
// Logs the job id, op and outcome only: never captions, comments, messages, tokens or usernames.
import { createWriteStream } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Unauthorized, type Api, type Job, type JobOutcome } from './api.ts';
import { Blocked, NeedsLogin, NotSupported, type Driver, type Folder, type LiDriver, type Message } from './driver.ts';

// The Worker calls a job lost after 40 minutes; deleting many stories is the slowest one.
const JOB_TIMEOUT_MS = 20 * 60_000;

export interface RunnerOptions {
  api: Api;
  driver: Driver;
  /** Runs the jobs whose op starts with li_. */
  linkedin: LiDriver;
  // The Worker's base URL and device token: media under <baseUrl>/agent/media/ is fetched with the token.
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  waitSeconds?: number;
  retryDelayMs?: number;
  maxMediaBytes?: number;
  jobTimeoutMs?: number;
  // Looks up a host's addresses; tests replace it.
  resolve?: (host: string) => Promise<string[]>;
}

interface Media {
  url: string;
  kind: 'image' | 'video';
}

// Error text goes to the Worker and into logs: first line only, short, no page content.
function shortMessage(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.split('\n')[0].slice(0, 160) || 'failed';
}

class BadArgs extends Error {}

// Addresses inside this Mac or its network. A link to one could pull a private page into a public post.
const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');
const isPrivate = (ip: string) => isIP(ip) === 0 || PRIVATE.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

const asString = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
const asLimit = (v: unknown, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(1, Math.min(50, Math.floor(v))) : fallback;
const asFolder = (v: unknown): Folder => {
  if (v === undefined || v === 'inbox') return 'inbox';
  if (v === 'requests' || v === 'hidden_requests') return v;
  throw new BadArgs('read_inbox: unknown folder');
};
const handle = (u: string) => u.trim().replace(/^@/, '').toLowerCase();

function mediaList(v: unknown, max: number, op: string): Media[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > max) throw new BadArgs(`${op}: media must hold 1 to ${max} items`);
  return v.map((m) => {
    const url = asString((m as Media)?.url);
    const kind = (m as Media)?.kind;
    if (!url || (kind !== 'image' && kind !== 'video')) throw new BadArgs(`${op}: each media item needs a url and a kind of image or video`);
    return { url, kind };
  });
}

function postUrl(v: unknown, op: string): string {
  const url = asString(v);
  if (!url || !/^https:\/\/www\.instagram\.com\/(p|reel|tv)\/[\w-]+/.test(url)) {
    throw new BadArgs(`${op}: url must be an instagram.com /p/ or /reel/ link`);
  }
  return url;
}

function linkedInPost(v: unknown, op: string): string {
  const url = asString(v);
  if (!url || !/^https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:(activity|share|ugcPost):\d+\/$/.test(url)) {
    throw new BadArgs(`${op}: url must be a linkedin.com/feed/update/ link`);
  }
  return url;
}

const required = (v: unknown, op: string, what: string): string => {
  const s = asString(v);
  if (!s) throw new BadArgs(`${op}: ${what} is required`);
  return s;
};

export function createRunner(o: RunnerOptions) {
  const fetchImpl = o.fetch ?? fetch;
  const log = o.log ?? ((l: string) => console.error(l));
  const base = o.baseUrl.replace(/\/+$/, '');
  const mediaPrefix = `${base}/agent/media/`;
  const maxBytes = o.maxMediaBytes ?? 100 * 1024 * 1024;
  const resolve = o.resolve ?? (async (host: string) => (await lookup(host, { all: true })).map((a) => a.address));

  // Follows redirects one at a time, so each hop is checked too.
  async function fetchPublic(link: string): Promise<Response> {
    let url = new URL(link);
    for (let hop = 0; hop < 6; hop++) {
      if (url.protocol !== 'https:') throw new Error('media url must be https');
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const addresses = isIP(host) ? [host] : await resolve(host);
      if (!addresses.length || addresses.some(isPrivate)) throw new Error('media url points inside a private network');
      const res = await fetchImpl(url.toString(), { redirect: 'manual', signal: AbortSignal.timeout(120_000) });
      const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!to) return res;
      await res.body?.cancel();
      url = new URL(to, url);
    }
    throw new Error('media url redirects too often');
  }

  const chains = new Map<string, Promise<unknown>>();
  const inflight = new Set<Promise<unknown>>();

  // Downloads each item to a temp file. The bearer token goes only to the Worker's own media URLs.
  async function downloadAll(items: Media[]): Promise<{ paths: string[]; cleanup: () => Promise<void> }> {
    const dir = await mkdtemp(join(tmpdir(), 'switchboard-media-'));
    const cleanup = () => rm(dir, { recursive: true, force: true });
    try {
      const paths: string[] = [];
      for (const [i, m] of items.entries()) {
        const own = m.url.startsWith(mediaPrefix);
        const res = own
          ? await fetchImpl(m.url, {
              headers: { authorization: `Bearer ${o.token}` },
              redirect: 'error',
              signal: AbortSignal.timeout(120_000),
            })
          : await fetchPublic(m.url);
        if (!res.ok || !res.body) throw new Error(`media download failed (HTTP ${res.status})`);
        if (Number(res.headers.get('content-length') ?? 0) > maxBytes) throw new Error('media too large');
        const type = res.headers.get('content-type') ?? '';
        const ext =
          m.kind === 'video'
            ? /quicktime/.test(type) ? '.mov' : /webm/.test(type) ? '.webm' : '.mp4'
            : /png/.test(type) ? '.png' : /webp/.test(type) ? '.webp' : /gif/.test(type) ? '.gif' : '.jpg';
        const path = join(dir, `media-${i}${ext}`);
        let size = 0;
        const counter = async function* (src: AsyncIterable<Uint8Array>) {
          for await (const chunk of src) {
            size += chunk.length;
            if (size > maxBytes) throw new Error('media too large');
            yield chunk;
          }
        };
        await pipeline(counter(Readable.fromWeb(res.body as never)), createWriteStream(path));
        paths.push(path);
      }
      return { paths, cleanup };
    } catch (e) {
      await cleanup();
      throw e;
    }
  }

  async function withMedia<T>(items: Media[], fn: (paths: string[]) => Promise<T>): Promise<T> {
    const { paths, cleanup } = await downloadAll(items);
    try {
      return await fn(paths);
    } finally {
      await cleanup();
    }
  }

  // Pictures go to the Worker, which shows them to Claude; the result holds only their file ids.
  async function withFiles(messages: Message[], site = 'instagram') {
    let n = 0;
    const out = [];
    for (const { media, ...m } of messages) {
      const items = [];
      for (const { data, ...item } of media ?? []) {
        const name = `${site}-${++n}.${(data?.type.split('/')[1] ?? '').replace('jpeg', 'jpg')}`;
        const file = data && (await o.api.saveFile(name, data.type, data.bytes).catch(() => undefined));
        items.push(file ? { ...item, file } : item);
      }
      out.push(items.length ? { ...m, media: items } : m);
    }
    return out;
  }

  const isLinkedIn = (job: Job) => job.op.startsWith('li_');

  async function linkedIn(job: Job): Promise<Record<string, unknown> | undefined> {
    const li = o.linkedin;
    const id = job.account_id;
    const args = job.args ?? {};
    const op = job.op.slice(3);
    const username = () => required(args.username, op, 'username');
    const url = () => linkedInPost(args.url, op);
    const noted = (result: Record<string, unknown>, note: string | undefined) => (note ? { ...result, note } : result);
    const posted = (done: string, link: string | undefined) => (link ? { [done]: true, url: link } : { [done]: true });
    li.expectOwner(id, job.username ?? '');
    switch (op) {
      case 'find_people':
        return { people: await li.findPeople(id, required(args.query, op, 'query'), asLimit(args.limit, 10)) };
      case 'read_inbox':
        return { threads: await li.readInbox(id, asLimit(args.limit, 20)) };
      case 'read_thread':
        return { messages: await withFiles(await li.readThread(id, username(), asLimit(args.limit, 30)), 'linkedin') };
      case 'send_dm': {
        const text = asString(args.text);
        const media = args.media === undefined ? [] : mediaList(args.media, 1, op);
        if (!text && !media.length) throw new BadArgs('send_dm: text or media is required');
        const to = username();
        return noted({ sent: true }, media.length ? await withMedia(media, (p) => li.sendDm(id, to, text, p[0])) : await li.sendDm(id, to, text));
      }
      case 'connect': {
        const note = asString(args.note);
        return noted({ invited: true, with_note: !!note }, await li.connect(id, username(), note));
      }
      case 'withdraw_invite':
        await li.withdrawInvite(id, username());
        return { withdrawn: true };
      case 'read_invites':
        return { invites: await li.readInvites(id, asLimit(args.limit, 20), args.direction === 'sent') };
      case 'accept_invite':
        await li.acceptInvite(id, username());
        return { accepted: true };
      case 'post': {
        const text = asString(args.text);
        const media = args.media === undefined ? [] : mediaList(args.media, 9, op);
        if (!text && !media.length) throw new BadArgs('post: text or media is required');
        return posted('posted', media.length ? await withMedia(media, (p) => li.post(id, text, p)) : await li.post(id, text, []));
      }
      case 'delete_post':
        await li.deletePost(id, url());
        return { deleted: true };
      case 'comment':
        await li.comment(id, url(), required(args.text, op, 'text'));
        return { commented: true };
      case 'delete_comment':
        await li.deleteComment(id, url(), required(args.text, op, 'text'));
        return { deleted: true };
      case 'like_post':
        return noted({ liked: true }, await li.setLike(id, url(), true));
      case 'unlike_post':
        return noted({ unliked: true }, await li.setLike(id, url(), false));
      case 'repost':
        return posted('reposted', await li.repost(id, url(), asString(args.text)));
      default:
        return undefined;
    }
  }

  async function execute(job: Job): Promise<JobOutcome> {
    const id = job.account_id;
    const args = job.args ?? {};
    const owner = handle(job.username ?? '');
    try {
      if (isLinkedIn(job)) {
        const result = await linkedIn(job);
        return result ? { ok: true, result } : { ok: false, error: 'unknown op' };
      }
      o.driver.expectOwner(id, owner);
      switch (job.op) {
        case 'read_inbox':
          return { ok: true, result: { threads: await o.driver.readInbox(id, asLimit(args.limit, 20), asFolder(args.folder)) } };
        case 'read_thread': {
          const username = asString(args.username);
          if (!username) throw new BadArgs('username is required');
          return { ok: true, result: { messages: await withFiles(await o.driver.readThread(id, handle(username), asLimit(args.limit, 30))) } };
        }
        case 'send_dm': {
          const username = asString(args.username);
          const text = asString(args.text);
          const media = args.media === undefined ? [] : mediaList(args.media, 1, 'send_dm');
          if (!username || (!text && !media.length)) throw new BadArgs('send_dm: username, and text or media, are required');
          const note = media.length
            ? await withMedia(media, (p) => o.driver.sendDm(id, handle(username), text, p[0]))
            : await o.driver.sendDm(id, handle(username), text);
          return { ok: true, result: note ? { sent: true, note } : { sent: true } };
        }
        case 'like_post': {
          const url = asString(args.url);
          if (!url) throw new BadArgs('url is required');
          await o.driver.likePost(id, url);
          return { ok: true, result: { liked: true } };
        }
        case 'comment': {
          const url = postUrl(args.url, 'comment');
          const text = asString(args.text);
          if (!text) throw new BadArgs('comment: text is required');
          await o.driver.comment(id, url, text);
          return { ok: true, result: { commented: true } };
        }
        case 'post': {
          const media = mediaList(args.media, 10, 'post');
          const caption = asString(args.caption);
          const url = await withMedia(media, (p) => o.driver.post(id, owner, p, caption));
          return { ok: true, result: url ? { posted: true, url } : { posted: true } };
        }
        case 'reel': {
          const media = mediaList(args.media, 1, 'reel');
          if (media[0].kind !== 'video') throw new BadArgs('reel: media must be a video');
          const caption = asString(args.caption);
          const url = await withMedia(media, (p) => o.driver.reel(id, owner, p[0], caption));
          return { ok: true, result: url ? { posted: true, url } : { posted: true } };
        }
        case 'story': {
          const media = mediaList(args.media, 1, 'story');
          await withMedia(media, (p) => o.driver.story(id, p[0]));
          return { ok: true, result: { posted: true } };
        }
        case 'repost': {
          const note = await o.driver.repost(id, postUrl(args.url, 'repost'));
          return { ok: true, result: note ? { reposted: true, note } : { reposted: true } };
        }
        case 'unlike_post': {
          const note = await o.driver.unlikePost(id, postUrl(args.url, 'unlike_post'));
          return { ok: true, result: note ? { unliked: true, note } : { unliked: true } };
        }
        case 'undo_repost': {
          const note = await o.driver.undoRepost(id, postUrl(args.url, 'undo_repost'));
          return { ok: true, result: note ? { undone: true, note } : { undone: true } };
        }
        case 'delete_comment': {
          const url = postUrl(args.url, 'delete_comment');
          const text = asString(args.text);
          if (!text) throw new BadArgs('delete_comment: text is required');
          await o.driver.deleteComment(id, url, text.trim());
          return { ok: true, result: { deleted: true } };
        }
        case 'delete_post': {
          await o.driver.deletePost(id, postUrl(args.url, 'delete_post'));
          return { ok: true, result: { deleted: true } };
        }
        case 'edit_caption': {
          const url = postUrl(args.url, 'edit_caption');
          const caption = asString(args.caption);
          if (!caption) throw new BadArgs('edit_caption: caption is required');
          await o.driver.editCaption(id, url, caption);
          return { ok: true, result: { edited: true } };
        }
        case 'delete_story': {
          if (args.which !== 'latest' && args.which !== 'all') throw new BadArgs('delete_story: which must be "latest" or "all"');
          return { ok: true, result: { deleted: await o.driver.deleteStory(id, args.which) } };
        }
        case 'unsend_dm': {
          const username = asString(args.username);
          const text = asString(args.text);
          if (!username || !text) throw new BadArgs('unsend_dm: username and text are required');
          await o.driver.unsendDm(id, handle(username), text.trim());
          return { ok: true, result: { unsent: true } };
        }
        case 'accept_request': {
          const username = asString(args.username);
          if (!username) throw new BadArgs('accept_request: username is required');
          const note = await o.driver.acceptRequest(id, handle(username));
          return { ok: true, result: note ? { accepted: true, note } : { accepted: true } };
        }
        case 'delete_request': {
          const username = asString(args.username);
          if (!username) throw new BadArgs('delete_request: username is required');
          await o.driver.deleteRequest(id, handle(username));
          return { ok: true, result: { deleted: true } };
        }
        default:
          return { ok: false, error: 'unknown op' };
      }
    } catch (e) {
      if (e instanceof BadArgs) return { ok: false, error: shortMessage(e) };
      if (e instanceof Blocked) {
        return { ok: false, code: 'blocked', error: `${isLinkedIn(job) ? 'LinkedIn' : 'Instagram'} showed a block (${shortMessage(e)})` };
      }
      if (e instanceof NotSupported) return { ok: false, code: 'not_supported', error: shortMessage(e) };
      if (e instanceof NeedsLogin) {
        await o.api.postStatus(id, 'needs_login').catch((err) => log(`status not delivered: ${shortMessage(err)}`));
        return { ok: false, code: 'needs_login', error: `needs sign-in: ${shortMessage(e)}` };
      }
      return { ok: false, error: shortMessage(e) };
    }
  }

  // A job that hangs must not block the account's next ones. Closing its Chrome ends whatever it was doing.
  async function withTimeout(job: Job): Promise<JobOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<JobOutcome>((r) => {
      timer = setTimeout(async () => {
        await (isLinkedIn(job) ? o.linkedin : o.driver).stop(job.account_id).catch((e) => log(`job ${job.id} browser not stopped: ${shortMessage(e)}`));
        r({ ok: false, error: `${job.op}: took too long and was stopped; it may or may not have gone through, so it was not retried` });
      }, o.jobTimeoutMs ?? JOB_TIMEOUT_MS);
    });
    try {
      return await Promise.race([execute(job), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function postWithRetry(jobId: string, outcome: JobOutcome) {
    const delay = o.retryDelayMs ?? 2000;
    for (let attempt = 1; ; attempt++) {
      try {
        await o.api.postResult(jobId, outcome);
        return;
      } catch (e) {
        if (attempt >= 4 || e instanceof Unauthorized) throw e;
        await new Promise((r) => setTimeout(r, delay * attempt));
      }
    }
  }

  // Never retries the browser action itself: only the report of its result.
  function handleJob(job: Job): Promise<void> {
    const prev = chains.get(job.account_id) ?? Promise.resolve();
    const run = prev.then(async () => {
      const outcome = await withTimeout(job);
      log(`job ${job.id} ${job.op} ${outcome.ok ? 'ok' : `failed${outcome.code ? ` (${outcome.code})` : ''}`}`);
      await postWithRetry(job.id, outcome).catch((e) => log(`job ${job.id} result not delivered: ${shortMessage(e)}`));
    });
    const tail = run.catch(() => { /* the loop logs it; this only lets the next job start */ });
    chains.set(job.account_id, tail);
    void tail.then(() => {
      if (chains.get(job.account_id) === tail) chains.delete(job.account_id);
    });
    return run;
  }

  async function loop(signal: AbortSignal): Promise<void> {
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const job = await o.api.nextJob(o.waitSeconds ?? 25, signal);
        backoff = 1000;
        if (job) {
          const p = handleJob(job).catch((e) => log(`job ${job.id} broke off: ${shortMessage(e)}`));
          inflight.add(p);
          void p.then(() => inflight.delete(p));
        }
      } catch (e) {
        if (signal.aborted) break;
        log(e instanceof Unauthorized ? 'Worker rejected the device token (401); check the pairing' : `poll failed: ${shortMessage(e)}`);
        const wait = e instanceof Unauthorized ? 30_000 : backoff;
        backoff = Math.min(backoff * 2, 30_000);
        await new Promise((r) => {
          const timer = setTimeout(r, wait);
          signal.addEventListener('abort', () => { clearTimeout(timer); r(undefined); }, { once: true });
        });
      }
    }
    await Promise.all(inflight);
  }

  return { handleJob, loop };
}
