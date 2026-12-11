// Instagram, run by a real browser on the owner's Mac. Each tool queues a job; the Mac takes it, does it in
// that account's own Chrome profile, and posts the result back (mac/CONTRACT.md).
import { z } from 'zod';
import type { Env } from '../config.ts';
import { randomToken } from '../crypto.ts';
import * as repo from '../db.ts';
import { untrusted } from '../text.ts';
import { type CallCtx, type Provider, ToolError, tool } from './kit.ts';

const POLL_MS = 1500;
const MAC_SEEN_MS = 90_000;

const handle = z
  .string()
  .trim()
  .transform((u) => u.replace(/^@/, '').toLowerCase())
  .pipe(
    z.string().regex(/^[a-z0-9._]{1,30}$/, 'an Instagram username: letters, numbers, dots and underscores'),
  );

/** Queues a job for the Mac and waits for its result. */
async function runJob(ctx: CallCtx, op: string, args: Record<string, unknown>): Promise<object> {
  const id = `jb_${randomToken(12)}`;
  await repo.createJob(ctx.env.db, ctx.env.keys, { id, account_id: ctx.account.id, op, args });
  return awaitJob(ctx.env, id, ctx.jobWaitMs);
}

/** Waits for a Mac job. Reads come back marked untrusted: other people wrote them. */
export async function awaitJob(env: Env, id: string, waitMs: number): Promise<object> {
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
        r.code === 'needs_login' ? 'needs_reauth' : r.code === 'paced' ? 'rate_limited' : 'upstream_error',
        `The Mac could not do it: ${String(r.error ?? 'unknown error').slice(0, 300)}`,
      );
    }
    if (Date.now() + POLL_MS > deadline) {
      const devices = await repo.listDevices(env.db);
      const macOn = devices.some((d) => d.last_seen_at && Date.now() - d.last_seen_at < MAC_SEEN_MS);
      return {
        id,
        status: job.status === 'running' ? 'running_on_mac' : 'waiting_for_mac',
        message: macOn
          ? 'The Mac is still working on it. Call switchboard_check with this id in a minute.'
          : 'The Mac with the Switchboard app seems to be off or asleep, so this is queued. It runs when the Mac is back. Call switchboard_check with this id later.',
      };
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

const from = (ctx: CallCtx) =>
  `from Instagram account "${ctx.account.label}" (${ctx.account.display_name ?? ''})`;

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
        'Lists the latest Direct message threads of one Instagram account: who, a preview, and whether unread.',
      kind: 'read',
      input: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
      run: (ctx, i) => runJob(ctx, 'read_inbox', i),
    }),
    tool({
      name: 'instagram_read_thread',
      description: 'Reads the latest messages in the Direct thread with one person.',
      kind: 'read',
      input: z.object({ username: handle, limit: z.number().int().min(1).max(100).default(30) }),
      run: (ctx, i) => runJob(ctx, 'read_thread', i),
    }),
    tool({
      name: 'instagram_send_dm',
      description:
        'Sends a Direct message, optionally with one picture (a public https link to a PNG or JPEG). The Mac paces sends to protect the account, so a send may wait.',
      kind: 'write',
      input: z.object({
        username: handle,
        text: z.string().min(1).max(2000),
        image_url: z.url().optional(),
      }),
      async preview(ctx, i) {
        return {
          action: 'Send an Instagram DM',
          summary: `To @${i.username} ${from(ctx)}`,
          details: `${from(ctx)}\nTo: @${i.username}\n${i.image_url ? `Picture: ${i.image_url}\n` : ''}\n${i.text}`,
        };
      },
      run: (ctx, i) => runJob(ctx, 'send_dm', i),
    }),
    tool({
      name: 'instagram_like_post',
      description: 'Likes one post or Reel by its link.',
      kind: 'write',
      input: z.object({
        url: z
          .url()
          .refine(
            (u) => /^https:\/\/(www\.)?instagram\.com\/(p|reel)\//.test(u),
            'an instagram.com/p/ or /reel/ link',
          ),
      }),
      async preview(ctx, i) {
        return {
          action: 'Like an Instagram post',
          summary: `${i.url} ${from(ctx)}`,
          details: `${from(ctx)}\nPost: ${i.url}`,
        };
      },
      run: (ctx, i) => runJob(ctx, 'like_post', i),
    }),
  ],
};

export const instagramHandle = handle;
