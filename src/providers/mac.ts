// Apps run by a real browser on the owner's Mac (Instagram, LinkedIn). Each tool queues a job; the Mac takes it, does
// it in that account's own Chrome profile, and posts the result back (mac/CONTRACT.md). The Worker spaces actions out
// and warns before one goes over the recommended limits (limits.ts).
import { z } from 'zod';
import type { Env } from '../config.ts';
import { randomToken } from '../crypto.ts';
import * as repo from '../db.ts';
import { findFile } from '../files.ts';
import { untrusted } from '../text.ts';
import { type CallCtx, type Preview, type ToolDef, ToolError } from './kit.ts';
import { localTime, plan, timezone } from './limits.ts';

const POLL_MS = 2500;
/** What a job's tool call returns; the rest depends on the action. */
type JobReply = { id: string; status: string } & Record<string, unknown>;

/** The Mac checks in at least every 25 seconds, even while it works on a job. */
const MAC_SEEN_MS = 40_000;

export const override = z
  .boolean()
  .default(false)
  .describe(
    'Go over the recommended limits (daily cap, spacing, active hours, pause after a block). Set true only after the owner has said so for this action: it raises the risk of the site limiting or banning the account.',
  );

const httpsUrl = z.url({ protocol: /^https$/, error: 'a link that starts with https://' });

export const mediaItem = z
  .object({
    url: httpsUrl.optional().describe('A public https link to the picture or video.'),
    file: z
      .string()
      .optional()
      .describe('Or a file id from any tool here (Drive, Slack, Gmail, …) or from upload_link.'),
    kind: z.enum(['image', 'video']).optional().describe('Worked out from the file when left out.'),
  })
  .refine((m) => !m.url !== !m.file, 'give either url or file');
export type MediaIn = z.infer<typeof mediaItem>;
export type Media = { url: string; kind: 'image' | 'video'; name: string };

const kindOf = (name: string): 'image' | 'video' =>
  /\.(mp4|mov|m4v|webm)(\?|$)/i.test(name) ? 'video' : 'image';

/** Resolves each item to a URL the Mac can download. Files in an app get a one-job link through this server. */
async function resolveMedia(ctx: CallCtx, items: MediaIn[], jobId?: string): Promise<Media[]> {
  const out: Media[] = [];
  for (const m of items) {
    if (m.url) {
      out.push({ url: m.url, kind: m.kind ?? kindOf(new URL(m.url).pathname), name: m.url });
      continue;
    }
    const { file: f, where } = await findFile(ctx.env, m.file ?? '');
    f.close?.();
    const kind =
      m.kind ?? (f.type.startsWith('video/') ? 'video' : f.type.startsWith('image/') ? 'image' : undefined);
    if (!kind) throw new ToolError('invalid_input', `${f.name} is ${f.type}, not a picture or video.`);
    if ((f.size ?? 0) > 100_000_000) throw new ToolError('invalid_input', `${f.name} is over 100 MB.`);
    let url = '';
    if (jobId) {
      const id = `md_${randomToken(16)}`;
      await repo.saveMedia(ctx.env.db, { id, job_id: jobId, file: m.file ?? '' });
      url = `${ctx.env.config.PUBLIC_URL}/agent/media/${id}`;
    }
    out.push({ url, kind, name: `${f.name} (${where})` });
  }
  return out;
}

/** Checks the limits and queues a job for when it may run, then waits for the Mac's result. */
export async function runJob(
  ctx: CallCtx,
  op: string,
  args: Record<string, unknown>,
  opts: { override?: boolean; media?: MediaIn[] } = {},
): Promise<JobReply> {
  const id = `jb_${randomToken(12)}`;
  const p = await plan(ctx.env, ctx.account.id, op, ctx.provider);
  if (p.over.length && !opts.override) throw overLimit(ctx, p.over);
  const media = opts.media ? await resolveMedia(ctx, opts.media, id) : undefined;
  await repo.createJob(ctx.env.db, ctx.env.keys, {
    id,
    account_id: ctx.account.id,
    op,
    args: media ? { ...args, media: media.map(({ url, kind }) => ({ url, kind })) } : args,
    not_before: opts.override ? Date.now() : p.runAt,
  });
  return awaitJob(ctx.env, id, ctx.jobWaitMs);
}

const overLimit = (ctx: CallCtx, over: string[]) =>
  new ToolError(
    'rate_limited',
    `${over.join(' ')} Going over raises the risk of ${ctx.provider.displayName} limiting or banning the account. Ask the owner; if they want to go ahead anyway, call again with override_limits: true.`,
  );

/** Waits for a Mac job. Reads come back marked untrusted: other people wrote them. */
export async function awaitJob(env: Env, id: string, waitMs: number): Promise<JobReply> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const job = await repo.jobOutcome(env.db, env.keys, id);
    if (!job) throw new ToolError('invalid_input', `No job has the id ${id}.`);
    if (job.status === 'done') {
      const result = (job.result ?? {}) as Record<string, unknown>;
      return ['threads', 'messages', 'people', 'invites'].some((k) => k in result)
        ? { id, status: 'done', content: untrusted(JSON.stringify(result)) }
        : { id, status: 'done', ...result };
    }
    if (job.status === 'failed') {
      const r = (job.result ?? {}) as { error?: string; code?: string };
      throw new ToolError(
        r.code === 'needs_login'
          ? 'needs_reauth'
          : r.code === 'not_supported'
            ? 'not_supported'
            : 'upstream_error',
        `The Mac could not do it: ${String(r.error ?? 'unknown error').slice(0, 300)}`,
      );
    }
    if (job.lost)
      throw new ToolError(
        'upstream_error',
        'The Mac was cut off partway through, so this may or may not have gone through. Ask the owner to check the app before doing it again.',
      );
    if (job.status === 'queued' && job.not_before > Date.now() + 5_000) {
      const tz = await timezone(env);
      return {
        id,
        status: 'scheduled',
        runs_at: `${localTime(job.not_before, tz)} (${tz})`,
        message: `Queued to stay within the recommended spacing. It runs at about ${localTime(job.not_before, tz)}. Call switchboard_check with this id after that.`,
      };
    }
    if (Date.now() + POLL_MS > deadline) {
      return {
        id,
        status: job.status === 'running' ? 'running_on_mac' : 'waiting_for_mac',
        message: (await macIsOn(env))
          ? 'The Mac is still working on it. Call switchboard_check with this id in a minute.'
          : 'The Mac with the Switchboard app seems to be off or asleep, so this is queued. It runs when the Mac is back. Call switchboard_check with this id later.',
      };
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

const from = (ctx: CallCtx) =>
  `${ctx.provider.displayName} account "${ctx.account.label}" (${ctx.account.display_name ?? ''})`;

/** The approval text: who acts, what, and how it sits against the recommended limits. */
export async function describe(
  ctx: CallCtx,
  op: string,
  action: string,
  summary: string,
  details: string[],
  overrideLimits: boolean,
): Promise<Preview> {
  const p = await plan(ctx.env, ctx.account.id, op, ctx.provider);
  if (p.over.length && !overrideLimits) throw overLimit(ctx, p.over);
  const notes = [
    ...p.over.map((o) => `OVER THE RECOMMENDED LIMIT, owner chose to push through: ${o}`),
    overrideLimits ? 'Runs now, without the usual spacing.' : p.spacing,
  ].filter(Boolean);
  return {
    action,
    summary: `${summary} · as ${from(ctx)}${p.over.length ? ' · OVER LIMIT' : ''}`,
    details: [`As: ${from(ctx)}`, ...details, ...notes].join('\n'),
  };
}

/** The approval's list of files. Runs before every publish, so `wrong` can also refuse a kind the site does not take. */
export async function mediaLines(
  ctx: CallCtx,
  media: MediaIn[],
  wrong?: (m: Media, all: Media[]) => string | undefined,
): Promise<string[]> {
  const items = await resolveMedia(ctx, media);
  for (const m of items) {
    const why = wrong?.(m, items);
    if (why) throw new ToolError('invalid_input', why);
  }
  return items.map((m, n) => `${media.length > 1 ? `${n + 1}. ` : ''}${m.kind}: ${m.name}`);
}

async function macIsOn(env: Env): Promise<boolean> {
  const devices = await repo.listDevices(env.db);
  return devices.some((d) => d.last_seen_at && Date.now() - d.last_seen_at < MAC_SEEN_MS);
}

const macOff = (ctx: CallCtx, write: boolean) =>
  new ToolError(
    'mac_offline',
    `${ctx.provider.displayName} runs on the owner's Mac, and the Mac is off, asleep, or the Switchboard app is closed. Nothing was done or queued. ${
      write
        ? 'Ask the owner: open the Mac and try again, or queue this to run by itself when the Mac is back (that can be up to 8 days later). Only if they choose to queue it, call again with queue_if_mac_off: true.'
        : 'Ask the owner to open the Mac, then try again.'
    }`,
  );

/** Nothing waits for a Mac that is off unless the owner said so: a post going out days later could surprise them. */
export function askBeforeQueuing(t: ToolDef): ToolDef {
  const write = t.kind === 'write';
  return {
    ...t,
    input: write
      ? t.input.extend({
          queue_if_mac_off: z
            .boolean()
            .default(false)
            .describe(
              'Queue this when the Mac is off, to run whenever it is back. Set true only after the owner has said so for this action.',
            ),
        })
      : t.input,
    preview:
      t.preview &&
      (async (ctx, { queue_if_mac_off, ...input }) => {
        const on = await macIsOn(ctx.env);
        if (!on && !queue_if_mac_off) throw macOff(ctx, write);
        const p = await (t.preview as NonNullable<ToolDef['preview']>)(ctx, input);
        return on ? p : { ...p, details: `${p.details}\nThe Mac is off: this runs when it is back.` };
      }),
    run: async (ctx, { queue_if_mac_off, ...input }) => {
      if (queue_if_mac_off) return t.run(ctx, input);
      if (!(await macIsOn(ctx.env))) throw macOff(ctx, write);
      const out = (await t.run(ctx, input)) as JobReply;
      // The Mac went to sleep just before this, and never took the job.
      if (
        out.status === 'waiting_for_mac' &&
        !(await macIsOn(ctx.env)) &&
        (await repo.cancelJob(ctx.env.db, out.id))
      )
        throw macOff(ctx, write);
      return out;
    },
  };
}
