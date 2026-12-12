// Instagram, run by a real browser on the owner's Mac. Each tool queues a job; the Mac takes it, does it in
// that account's own Chrome profile, and posts the result back (mac/CONTRACT.md). The Worker spaces actions out
// and warns before one goes over the recommended limits (limits.ts).
import { z } from 'zod';
import type { Env } from '../config.ts';
import { randomToken } from '../crypto.ts';
import * as repo from '../db.ts';
import { untrusted } from '../text.ts';
import { google } from './google/index.ts';
import { CallCtx, type Preview, type Provider, type ToolDef, ToolError, tool } from './kit.ts';
import { localTime, plan, timezone } from './limits.ts';

const POLL_MS = 2500;
/** What a job's tool call returns; the rest depends on the action. */
type JobReply = { id: string; status: string } & Record<string, unknown>;

/** The Mac checks in at least every 25 seconds, even while it works on a job. */
const MAC_SEEN_MS = 40_000;

const handle = z
  .string()
  .trim()
  .transform((u) => u.replace(/^@/, '').toLowerCase())
  .pipe(
    z.string().regex(/^[a-z0-9._]{1,30}$/, 'an Instagram username: letters, numbers, dots and underscores'),
  );

const POST_LINK = /^https:\/\/(?:www\.)?instagram\.com\/(?:[\w.]+\/)?(p|reel|reels)\/([\w-]+)/;
/** Any form of a post link, rewritten to the short one: instagram.com/<user>/reel/X → instagram.com/reel/X. */
const postUrl = z
  .url()
  .refine((u) => POST_LINK.test(u), 'a link to an Instagram post or Reel')
  .transform((u) => {
    const [, kind, id] = POST_LINK.exec(u) ?? [];
    return `https://www.instagram.com/${kind === 'p' ? 'p' : 'reel'}/${id}/`;
  });

const override = z
  .boolean()
  .default(false)
  .describe(
    'Go over the recommended limits (daily cap, spacing, active hours, pause after a block). Set true only after the owner has said so for this action: it raises the risk of Instagram limiting or banning the account.',
  );

const httpsUrl = z.url({ protocol: /^https$/, error: 'a link that starts with https://' });

const mediaItem = z
  .object({
    url: httpsUrl.optional().describe('A public https link to the picture or video.'),
    drive_account: z
      .string()
      .optional()
      .describe('The Google account (its Switchboard name) holding the file.'),
    drive_file_id: z.string().optional().describe('The Drive file id, from drive_search.'),
    kind: z.enum(['image', 'video']).optional().describe('Worked out from the file when left out.'),
  })
  .refine(
    (m) => !!m.url !== !!(m.drive_account && m.drive_file_id),
    'give either url, or drive_account and drive_file_id',
  );
type MediaIn = z.infer<typeof mediaItem>;
type Media = { url: string; kind: 'image' | 'video'; name: string };

const kindOf = (name: string): 'image' | 'video' =>
  /\.(mp4|mov|m4v|webm)(\?|$)/i.test(name) ? 'video' : 'image';

/** Resolves each item to a URL the Mac can download. Drive files get a one-job link through this server. */
async function resolveMedia(ctx: CallCtx, items: MediaIn[], jobId?: string): Promise<Media[]> {
  const out: Media[] = [];
  for (const m of items) {
    if (m.url) {
      out.push({ url: m.url, kind: m.kind ?? kindOf(new URL(m.url).pathname), name: m.url });
      continue;
    }
    const g = await repo.findAccount(ctx.env.db, 'google', m.drive_account ?? '');
    if (!g) throw new ToolError('account_not_found', `No Google account is named "${m.drive_account}".`);
    const gctx = new CallCtx(ctx.env, google, g);
    const f = await gctx.api<{ name: string; mimeType: string; size?: string }>(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(m.drive_file_id ?? '')}?fields=name,mimeType,size&supportsAllDrives=true`,
    );
    const kind =
      m.kind ??
      (f.mimeType.startsWith('video/') ? 'video' : f.mimeType.startsWith('image/') ? 'image' : undefined);
    if (!kind) throw new ToolError('invalid_input', `${f.name} is ${f.mimeType}, not a picture or video.`);
    if (Number(f.size ?? 0) > 100_000_000) throw new ToolError('invalid_input', `${f.name} is over 100 MB.`);
    let url = '';
    if (jobId) {
      const id = `md_${randomToken(16)}`;
      await repo.saveMedia(ctx.env.db, {
        id,
        job_id: jobId,
        account_id: g.id,
        file_id: m.drive_file_id ?? '',
      });
      url = `${ctx.env.config.PUBLIC_URL}/agent/media/${id}`;
    }
    out.push({ url, kind, name: `${f.name} (Drive, ${g.label})` });
  }
  return out;
}

/** Checks the limits and queues a job for when it may run, then waits for the Mac's result. */
async function runJob(
  ctx: CallCtx,
  op: string,
  args: Record<string, unknown>,
  opts: { override?: boolean; media?: MediaIn[] } = {},
): Promise<JobReply> {
  const id = `jb_${randomToken(12)}`;
  const p = await plan(ctx.env, ctx.account.id, op);
  if (p.over.length && !opts.override) throw overLimit(p.over);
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

const overLimit = (over: string[]) =>
  new ToolError(
    'rate_limited',
    `${over.join(' ')} Going over raises the risk of Instagram limiting or banning the account. Ask the owner; if they want to go ahead anyway, call again with override_limits: true.`,
  );

/** Waits for a Mac job. Reads come back marked untrusted: other people wrote them. */
export async function awaitJob(env: Env, id: string, waitMs: number): Promise<JobReply> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const job = await repo.jobOutcome(env.db, env.keys, id);
    if (!job) throw new ToolError('invalid_input', `No job has the id ${id}.`);
    if (job.status === 'done') {
      const result = (job.result ?? {}) as Record<string, unknown>;
      return 'threads' in result || 'messages' in result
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
        'The Mac was cut off partway through, so this may or may not have gone through. Ask the owner to check Instagram before doing it again.',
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

const from = (ctx: CallCtx) => `Instagram account "${ctx.account.label}" (${ctx.account.display_name ?? ''})`;

/** The approval text: who acts, what, and how it sits against the recommended limits. */
async function describe(
  ctx: CallCtx,
  op: string,
  action: string,
  summary: string,
  details: string[],
  overrideLimits: boolean,
): Promise<Preview> {
  const p = await plan(ctx.env, ctx.account.id, op);
  if (p.over.length && !overrideLimits) throw overLimit(p.over);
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

/** The approval's list of files. Runs before every publish, so it also checks the kind a reel or story needs. */
async function mediaLines(ctx: CallCtx, media: MediaIn[], only?: 'image' | 'video'): Promise<string[]> {
  const items = await resolveMedia(ctx, media);
  const wrong = only && items.find((m) => m.kind !== only);
  if (wrong)
    throw new ToolError(
      'invalid_input',
      only === 'video'
        ? `A reel needs a video; ${wrong.name} is a picture.`
        : `A story needs a picture: Instagram's website takes no video stories. ${wrong.name} is a video.`,
    );
  return items.map((m, n) => `${media.length > 1 ? `${n + 1}. ` : ''}${m.kind}: ${m.name}`);
}

async function macIsOn(env: Env): Promise<boolean> {
  const devices = await repo.listDevices(env.db);
  return devices.some((d) => d.last_seen_at && Date.now() - d.last_seen_at < MAC_SEEN_MS);
}

const macOff = (write: boolean) =>
  new ToolError(
    'mac_offline',
    `Instagram runs on the owner's Mac, and the Mac is off, asleep, or the Switchboard app is closed. Nothing was done or queued. ${
      write
        ? 'Ask the owner: open the Mac and try again, or queue this to run by itself when the Mac is back (that can be up to 8 days later). Only if they choose to queue it, call again with queue_if_mac_off: true.'
        : 'Ask the owner to open the Mac, then try again.'
    }`,
  );

/** Nothing waits for a Mac that is off unless the owner said so: a post going out days later could surprise them. */
function askBeforeQueuing(t: ToolDef): ToolDef {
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
        if (!on && !queue_if_mac_off) throw macOff(write);
        const p = await (t.preview as NonNullable<ToolDef['preview']>)(ctx, input);
        return on ? p : { ...p, details: `${p.details}\nThe Mac is off: this runs when it is back.` };
      }),
    run: async (ctx, { queue_if_mac_off, ...input }) => {
      if (queue_if_mac_off) return t.run(ctx, input);
      if (!(await macIsOn(ctx.env))) throw macOff(write);
      const out = (await t.run(ctx, input)) as JobReply;
      // The Mac went to sleep just before this, and never took the job.
      if (
        out.status === 'waiting_for_mac' &&
        !(await macIsOn(ctx.env)) &&
        (await repo.cancelJob(ctx.env.db, out.id))
      )
        throw macOff(write);
      return out;
    },
  };
}

const publishInput = (max: number) =>
  z.object({
    media: z.array(mediaItem).min(1).max(max),
    caption: z.string().max(2200).optional(),
    override_limits: override,
  });

export const instagramProvider: Provider = {
  id: 'instagram',
  displayName: 'Instagram',
  auth: { kind: 'browser' },
  async whoami(ctx) {
    return {
      externalId: ctx.account.external_id ?? ctx.account.id,
      displayName: ctx.account.display_name ?? '',
    };
  },
  tools: [
    tool({
      name: 'instagram_read_inbox',
      description:
        'Lists the latest Direct message threads of one Instagram account: display name, username, a preview, and whether unread. Messages from strangers wait in the folder "requests", and ones Instagram suspects are spam in "hidden_requests". Opens no conversation, so nobody is shown "Seen". A request must be accepted (instagram_accept_request) before it can be answered. A group chat has no username.',
      kind: 'read',
      input: z.object({
        folder: z.enum(['inbox', 'requests', 'hidden_requests']).default('inbox'),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      run: (ctx, i) => runJob(ctx, 'read_inbox', i),
    }),
    tool({
      name: 'instagram_read_thread',
      description:
        'Reads the latest messages in the Direct thread with one person. This opens the chat, so the person sees "Seen" (except for a request not accepted yet). When a preview is enough, use instagram_read_inbox, which shows nobody anything.',
      kind: 'read',
      input: z.object({ username: handle, limit: z.number().int().min(1).max(100).default(30) }),
      run: (ctx, i) => runJob(ctx, 'read_thread', i),
    }),
    tool({
      name: 'instagram_send_dm',
      description:
        'Sends a Direct message, optionally with one picture (a public https link to a PNG or JPEG). Instagram refuses pictures until the person has accepted the chat; the result then says only the text went out. Sends are spaced out to protect the account, so one may be queued for later.',
      kind: 'write',
      input: z.object({
        username: handle,
        text: z.string().min(1).max(2000),
        image_url: httpsUrl.optional(),
        override_limits: override,
      }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'send_dm',
          'Send an Instagram DM',
          `To @${i.username}`,
          [`To: @${i.username}`, ...(i.image_url ? [`Picture: ${i.image_url}`] : []), '', i.text, ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'send_dm', i, { override: override_limits }),
    }),
    tool({
      name: 'instagram_like_post',
      description: 'Likes one post or Reel by its link.',
      kind: 'write',
      input: z.object({ url: postUrl, override_limits: override }),
      preview: (ctx, i) =>
        describe(ctx, 'like_post', 'Like an Instagram post', i.url, [`Post: ${i.url}`], i.override_limits),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'like_post', i, { override: override_limits }),
    }),
    tool({
      name: 'instagram_comment',
      description: 'Comments on one post or Reel by its link.',
      kind: 'write',
      input: z.object({ url: postUrl, text: z.string().min(1).max(2200), override_limits: override }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'comment',
          'Comment on an Instagram post',
          i.url,
          [`Post: ${i.url}`, '', i.text, ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'comment', i, { override: override_limits }),
    }),
    tool({
      name: 'instagram_post',
      description:
        'Publishes a feed post: one picture or video, or a carousel of up to 10, with an optional caption. Media come from a public https link or a Google Drive file of a connected Google account.',
      kind: 'write',
      input: publishInput(10),
      preview: async (ctx, i) =>
        describe(
          ctx,
          'post',
          i.media.length > 1
            ? `Publish a carousel post (${i.media.length} items)`
            : 'Publish an Instagram post',
          i.caption ? `Caption: ${i.caption.slice(0, 80)}` : 'No caption',
          [...(await mediaLines(ctx, i.media)), '', i.caption ?? '(no caption)', ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, media, ...i }) =>
        runJob(ctx, 'post', i, { override: override_limits, media }),
    }),
    tool({
      name: 'instagram_post_reel',
      description: 'Publishes a Reel from one video, with an optional caption.',
      kind: 'write',
      input: publishInput(1),
      preview: async (ctx, i) =>
        describe(
          ctx,
          'reel',
          'Publish an Instagram Reel',
          i.caption ? `Caption: ${i.caption.slice(0, 80)}` : 'No caption',
          [...(await mediaLines(ctx, i.media, 'video')), '', i.caption ?? '(no caption)', ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, media, ...i }) =>
        runJob(ctx, 'reel', i, { override: override_limits, media }),
    }),
    tool({
      name: 'instagram_post_story',
      description: "Publishes a story from one picture (JPEG). Instagram's website takes no video stories.",
      kind: 'write',
      input: z.object({ media: z.array(mediaItem).length(1), override_limits: override }),
      preview: async (ctx, i) =>
        describe(
          ctx,
          'story',
          'Publish an Instagram story',
          'One story',
          await mediaLines(ctx, i.media, 'image'),
          i.override_limits,
        ),
      run: (ctx, { override_limits, media }) =>
        runJob(ctx, 'story', {}, { override: override_limits, media }),
    }),
    tool({
      name: 'instagram_repost',
      description: "Reposts someone's post or Reel to this account, where Instagram's website offers it.",
      kind: 'write',
      input: z.object({ url: postUrl, override_limits: override }),
      preview: (ctx, i) =>
        describe(ctx, 'repost', 'Repost on Instagram', i.url, [`Post: ${i.url}`], i.override_limits),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'repost', i, { override: override_limits }),
    }),
    tool({
      name: 'instagram_edit_caption',
      description: "Replaces the whole caption of one of this account's own posts or Reels.",
      kind: 'write',
      input: z.object({ url: postUrl, caption: z.string().max(2200) }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'edit_caption',
          'Edit an Instagram caption',
          i.url,
          [`Post: ${i.url}`, 'New caption:', '', i.caption || '(empty)'],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'edit_caption', i),
    }),
    tool({
      name: 'instagram_delete_post',
      description: "Deletes one of this account's own posts or Reels.",
      kind: 'write',
      input: z.object({ url: postUrl }),
      preview: (ctx, i) =>
        describe(ctx, 'delete_post', 'Delete an Instagram post', i.url, [`Post: ${i.url}`], false),
      run: (ctx, i) => runJob(ctx, 'delete_post', i),
    }),
    tool({
      name: 'instagram_delete_story',
      description: "Deletes this account's latest story, or all of its current stories.",
      kind: 'write',
      input: z.object({ which: z.enum(['latest', 'all']).default('latest') }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'delete_story',
          i.which === 'all' ? 'Delete ALL current Instagram stories' : 'Delete the latest Instagram story',
          i.which === 'all' ? 'Every current story' : 'Latest story',
          [],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'delete_story', i),
    }),
    tool({
      name: 'instagram_delete_comment',
      description:
        "Deletes this account's own comment on a post, found by its exact text. Instagram's website cannot edit a comment: to change one, delete it and comment again.",
      kind: 'write',
      input: z.object({ url: postUrl, text: z.string().min(1).describe('The exact text of the comment.') }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'delete_comment',
          'Delete an Instagram comment',
          i.url,
          [`Post: ${i.url}`, 'Comment:', '', i.text],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'delete_comment', i),
    }),
    tool({
      name: 'instagram_unlike_post',
      description: "Removes this account's like from a post or Reel.",
      kind: 'write',
      input: z.object({ url: postUrl }),
      preview: (ctx, i) =>
        describe(ctx, 'unlike_post', 'Unlike an Instagram post', i.url, [`Post: ${i.url}`], false),
      run: (ctx, i) => runJob(ctx, 'unlike_post', i),
    }),
    tool({
      name: 'instagram_undo_repost',
      description: "Removes this account's repost of a post or Reel.",
      kind: 'write',
      input: z.object({ url: postUrl }),
      preview: (ctx, i) =>
        describe(ctx, 'undo_repost', 'Undo an Instagram repost', i.url, [`Post: ${i.url}`], false),
      run: (ctx, i) => runJob(ctx, 'undo_repost', i),
    }),
    tool({
      name: 'instagram_unsend_dm',
      description:
        "Unsends this account's own Direct message to one person, found by its exact text. They may already have seen it.",
      kind: 'write',
      input: z.object({
        username: handle,
        text: z.string().min(1).describe('The exact text of the message.'),
      }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'unsend_dm',
          'Unsend an Instagram DM',
          `To @${i.username}`,
          [`To: @${i.username}`, 'Message:', '', i.text],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'unsend_dm', i),
    }),
    tool({
      name: 'instagram_accept_request',
      description:
        'Accepts one waiting message request, so the chat moves to the inbox and can be answered. The person can then see when their messages are read, see activity status, and call. Instagram has no undo for this.',
      kind: 'write',
      input: z.object({ username: handle }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'accept_request',
          'Accept an Instagram message request',
          `From @${i.username}`,
          [`From: @${i.username}`, 'They will be able to see when you read their messages, and call you.'],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'accept_request', i),
    }),
    tool({
      name: 'instagram_delete_request',
      description:
        'Deletes one waiting message request without accepting it. Cannot be undone. The person is not blocked and can write again.',
      kind: 'write',
      input: z.object({ username: handle }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'delete_request',
          'Delete an Instagram message request',
          `From @${i.username}`,
          [`From: @${i.username}`, 'The request is deleted for good. They are not blocked.'],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'delete_request', i),
    }),
  ].map(askBeforeQueuing),
};

export const instagramHandle = handle;
