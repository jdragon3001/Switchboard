// Takes jobs from the Worker, runs each on its account's browser, posts the result.
// One action at a time per account. The Worker owns limits and pacing, so every job runs straight away;
// the Mac only detects blocks. A failed write is never retried: a half-done post or message retried
// would be a duplicate.
// Logs the job id, op and outcome only: never captions, comments, messages, tokens or usernames.
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Unauthorized, type Api, type Job, type JobOutcome } from './api.ts';
import { Blocked, NeedsLogin, NotSupported, type Driver, type Folder } from './driver.ts';

export interface RunnerOptions {
  api: Api;
  driver: Driver;
  // The Worker's base URL and device token: media under <baseUrl>/agent/media/ is fetched with the token.
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  waitSeconds?: number;
  retryDelayMs?: number;
  maxMediaBytes?: number;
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

export function createRunner(o: RunnerOptions) {
  const fetchImpl = o.fetch ?? fetch;
  const log = o.log ?? ((l: string) => console.error(l));
  const base = o.baseUrl.replace(/\/+$/, '');
  const mediaPrefix = `${base}/agent/media/`;
  const maxBytes = o.maxMediaBytes ?? 100 * 1024 * 1024;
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
        if (!/^https:\/\//i.test(m.url) && !own) throw new Error('media url must be https');
        const res = await fetchImpl(m.url, {
          headers: own ? { authorization: `Bearer ${o.token}` } : {},
          signal: AbortSignal.timeout(120_000),
        });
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

  async function execute(job: Job): Promise<JobOutcome> {
    const id = job.account_id;
    const args = job.args ?? {};
    const owner = handle(job.username ?? '');
    o.driver.expectOwner(id, owner);
    try {
      switch (job.op) {
        case 'read_inbox':
          return { ok: true, result: { threads: await o.driver.readInbox(id, asLimit(args.limit, 20), asFolder(args.folder)) } };
        case 'read_thread': {
          const username = asString(args.username);
          if (!username) throw new BadArgs('username is required');
          return { ok: true, result: { messages: await o.driver.readThread(id, handle(username), asLimit(args.limit, 30)) } };
        }
        case 'send_dm': {
          const username = asString(args.username);
          const text = asString(args.text);
          if (!username || !text) throw new BadArgs('username and text are required');
          const imageUrl = asString(args.image_url);
          const note = imageUrl
            ? await withMedia([{ url: imageUrl, kind: 'image' }], (p) => o.driver.sendDm(id, handle(username), text, p[0]))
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
        return { ok: false, code: 'blocked', error: `Instagram showed a block (${shortMessage(e)})` };
      }
      if (e instanceof NotSupported) return { ok: false, code: 'not_supported', error: shortMessage(e) };
      if (e instanceof NeedsLogin) {
        await o.api.postStatus(id, 'needs_login').catch(() => {});
        return { ok: false, code: 'needs_login', error: `needs sign-in: ${shortMessage(e)}` };
      }
      return { ok: false, error: shortMessage(e) };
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
      const outcome = await execute(job);
      log(`job ${job.id} ${job.op} ${outcome.ok ? 'ok' : `failed${outcome.code ? ` (${outcome.code})` : ''}`}`);
      await postWithRetry(job.id, outcome).catch((e) => log(`job ${job.id} result not delivered: ${shortMessage(e)}`));
    });
    const tail = run.catch(() => {});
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
          const p = handleJob(job).catch(() => {});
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
