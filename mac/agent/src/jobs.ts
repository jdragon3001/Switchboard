// Takes jobs from the Worker, runs each on its account's browser, posts the result.
// One action at a time per account; pacing and freeze state per account.
// Logs the job id, op and outcome only: never message text, tokens or usernames.
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Unauthorized, type Api, type Job, type JobOutcome } from './api.ts';
import { Blocked, NeedsLogin, NotSent, type Driver } from './driver.ts';
import { check, describeRetry, freeze, frozen, record, unrecord, DEFAULT_LIMITS, type Kind, type Limits, type Verdict } from './pacing.ts';
import type { Store } from './store.ts';

export interface RunnerOptions {
  api: Api;
  driver: Driver;
  store: Store;
  now?: () => Date;
  random?: () => number;
  limits?: Limits;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  waitSeconds?: number;
  retryDelayMs?: number;
  maxImageBytes?: number;
}

const GAP_JITTER_MS: Record<Kind, number> = { dm: 3 * 60_000, like: 30_000 };

// Error text goes to the Worker and into logs: first line only, short, no page content.
function shortMessage(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.split('\n')[0].slice(0, 160) || 'failed';
}

const asString = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
const asLimit = (v: unknown, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(1, Math.min(50, Math.floor(v))) : fallback;
const handle = (u: string) => u.trim().replace(/^@/, '').toLowerCase();

export function createRunner(o: RunnerOptions) {
  const now = o.now ?? (() => new Date());
  const random = o.random ?? Math.random;
  const limits = o.limits ?? DEFAULT_LIMITS;
  const fetchImpl = o.fetch ?? fetch;
  const log = o.log ?? ((l: string) => console.error(l));
  const chains = new Map<string, Promise<unknown>>();
  const inflight = new Set<Promise<unknown>>();

  async function downloadImage(url: string): Promise<{ path: string; dir: string }> {
    if (!/^https:\/\//i.test(url)) throw new NotSent('image_url must be https');
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok || !res.body) throw new NotSent(`image download failed (HTTP ${res.status})`);
    const max = o.maxImageBytes ?? 15 * 1024 * 1024;
    if (Number(res.headers.get('content-length') ?? 0) > max) throw new NotSent('image too large');
    const type = res.headers.get('content-type') ?? '';
    const ext = /png/.test(type) ? '.png' : /webp/.test(type) ? '.webp' : /gif/.test(type) ? '.gif' : '.jpg';
    const dir = await mkdtemp(join(tmpdir(), 'switchboard-img-'));
    const path = join(dir, `image${ext}`);
    let size = 0;
    const counter = async function* (src: AsyncIterable<Uint8Array>) {
      for await (const chunk of src) {
        size += chunk.length;
        if (size > max) throw new NotSent('image too large');
        yield chunk;
      }
    };
    try {
      await pipeline(counter(Readable.fromWeb(res.body as never)), createWriteStream(path));
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    }
    return { path, dir };
  }

  async function execute(job: Job): Promise<JobOutcome> {
    const id = job.account_id;
    const args = job.args ?? {};
    const state = o.store.load(id);
    const t = now();

    const f = frozen(state, t);
    if (!f.ok) return { ok: false, code: 'paced', error: describeRetry(f) };

    const refuse = (v: Verdict): JobOutcome | null => (v.ok ? null : { ok: false, code: 'paced', error: describeRetry(v) });

    try {
      switch (job.op) {
        case 'read_inbox': {
          const threads = await o.driver.readInbox(id, asLimit(args.limit, 20));
          return { ok: true, result: { threads } };
        }
        case 'read_thread': {
          const username = asString(args.username);
          if (!username) return { ok: false, error: 'username is required' };
          const messages = await o.driver.readThread(id, handle(username), asLimit(args.limit, 30));
          return { ok: true, result: { messages } };
        }
        case 'send_dm': {
          const username = asString(args.username);
          const text = asString(args.text);
          if (!username || !text) return { ok: false, error: 'username and text are required' };
          const target = handle(username);
          const jitter = Math.floor(random() * GAP_JITTER_MS.dm);
          const refused = refuse(check(state, 'dm', target, t, limits, jitter));
          if (refused) return refused;
          const imageUrl = asString(args.image_url);
          let image: { path: string; dir: string } | undefined;
          // Take the slot before touching the browser: a half-sent message must still count.
          record(state, 'dm', target, t);
          o.store.save(id, state);
          try {
            image = imageUrl ? await downloadImage(imageUrl) : undefined;
            const note = await o.driver.sendDm(id, target, text, image?.path);
            return { ok: true, result: note ? { sent: true, note } : { sent: true } };
          } catch (e) {
            if (e instanceof NotSent) {
              unrecord(state, 'dm', target, t.getTime());
              o.store.save(id, state);
            }
            throw e;
          } finally {
            if (image) await rm(image.dir, { recursive: true, force: true });
          }
        }
        case 'like_post': {
          const url = asString(args.url);
          if (!url) return { ok: false, error: 'url is required' };
          const target = url.split(/[?#]/)[0].replace(/\/+$/, '');
          const jitter = Math.floor(random() * GAP_JITTER_MS.like);
          const refused = refuse(check(state, 'like', target, t, limits, jitter));
          if (refused) return refused;
          record(state, 'like', target, t);
          o.store.save(id, state);
          try {
            await o.driver.likePost(id, url);
          } catch (e) {
            if (e instanceof NotSent) {
              unrecord(state, 'like', target, t.getTime());
              o.store.save(id, state);
            }
            throw e;
          }
          return { ok: true, result: { liked: true } };
        }
        default:
          return { ok: false, error: 'unknown op' };
      }
    } catch (e) {
      if (e instanceof Blocked) {
        const s = o.store.load(id);
        freeze(s, shortMessage(e), now());
        o.store.save(id, s);
        return { ok: false, code: 'blocked', error: `Instagram showed a block (${shortMessage(e)}); this account is frozen for 48 hours` };
      }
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
