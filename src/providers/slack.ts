import { z } from 'zod';
import type { Credential } from '../db.ts';
import { decodeEntities, untrusted } from '../text.ts';
import { type CallCtx, type Provider, ToolError, tool } from './kit.ts';

const API = 'https://slack.com/api';
const CACHE_MS = 10 * 60 * 1000;
const REAUTH = new Set([
  'invalid_auth',
  'token_revoked',
  'account_inactive',
  'not_authed',
  'invalid_refresh_token',
]);

/** Calls a Slack Web API method. Slack answers HTTP 200 with ok:false for most errors. */
async function slack<T>(
  ctx: CallCtx,
  method: string,
  params: Record<string, string | number | undefined>,
): Promise<T> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  for (let attempt = 0; ; attempt++) {
    const r = await ctx.api<{ ok: boolean; error?: string } & T>(`${API}/${method}?${q}`);
    if (r.ok) return r;
    if (r.error === 'token_expired' && attempt === 0) {
      await ctx.refresh();
      continue;
    }
    if (r.error && REAUTH.has(r.error)) return ctx.markNeedsReauth();
    if (r.error === 'channel_not_found' || r.error === 'thread_not_found') {
      throw new ToolError(
        'invalid_input',
        `Slack says ${r.error}. Use slack_list_channels to find the channel id.`,
      );
    }
    if (r.error === 'missing_scope') {
      throw new ToolError(
        'upstream_error',
        'The Slack app is missing a permission. Reconnect the workspace in Switchboard.',
      );
    }
    throw new ToolError('upstream_error', `Slack error: ${r.error ?? 'unknown'}`);
  }
}

// Per-account caches, so names resolve without a request per message.
const userCache = new Map<string, { at: number; names: Map<string, string> }>();
const channelCache = new Map<string, { at: number; channels: Channel[] }>();

interface Channel {
  id: string;
  name?: string;
  is_im?: boolean;
  is_mpim?: boolean;
  is_private?: boolean;
  user?: string;
  topic?: { value?: string };
}

async function userNames(ctx: CallCtx, ids: Iterable<string>): Promise<Map<string, string>> {
  let entry = userCache.get(ctx.account.id);
  if (!entry || Date.now() - entry.at > CACHE_MS) {
    entry = { at: Date.now(), names: new Map() };
    userCache.set(ctx.account.id, entry);
  }
  const names = entry.names;
  const missing = [...new Set(ids)].filter((id) => !names.has(id)).slice(0, 30);
  await Promise.all(
    missing.map(async (id) => {
      try {
        const r = await slack<{
          user: { real_name?: string; name?: string; profile?: { display_name?: string } };
        }>(ctx, 'users.info', { user: id });
        names.set(id, r.user.profile?.display_name || r.user.real_name || r.user.name || id);
      } catch {
        names.set(id, id);
      }
    }),
  );
  return names;
}

async function myChannels(ctx: CallCtx): Promise<Channel[]> {
  const hit = channelCache.get(ctx.account.id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.channels;
  const channels: Channel[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const r = await slack<{ channels: Channel[]; response_metadata?: { next_cursor?: string } }>(
      ctx,
      'users.conversations',
      {
        types: 'public_channel,private_channel,mpim,im',
        exclude_archived: 'true',
        limit: 200,
        cursor,
      },
    );
    channels.push(...r.channels);
    cursor = r.response_metadata?.next_cursor;
    if (!cursor) break;
  }
  channelCache.set(ctx.account.id, { at: Date.now(), channels });
  return channels;
}

/** Accepts a channel id, "#name" or "name". */
async function channelId(ctx: CallCtx, channel: string): Promise<string> {
  if (/^[CDG][A-Z0-9]{6,}$/.test(channel)) return channel;
  const name = channel.replace(/^#/, '').toLowerCase();
  const found = (await myChannels(ctx)).find((c) => c.name?.toLowerCase() === name);
  if (!found)
    throw new ToolError(
      'invalid_input',
      `No channel named "${channel}" among your channels. Use slack_list_channels.`,
    );
  return found.id;
}

/** Rewrites Slack markup (<@U1>, <#C1|name>, <url|label>) as readable text. */
function readableText(text: string, names: Map<string, string>): string {
  return decodeEntities(
    text
      .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_m, id: string) => `@${names.get(id) ?? id}`)
      .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/g, '#$1')
      .replace(/<!(here|channel|everyone)[^>]*>/g, '@$1')
      .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
      .replace(/<(https?:[^>]+)>/g, '$1'),
  );
}

interface Msg {
  ts: string;
  user?: string;
  username?: string;
  bot_id?: string;
  text?: string;
  thread_ts?: string;
  reply_count?: number;
  files?: { name?: string }[];
}

async function render(ctx: CallCtx, messages: Msg[]) {
  const ids = new Set<string>();
  for (const m of messages) {
    if (m.user) ids.add(m.user);
    for (const x of (m.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)) if (x[1]) ids.add(x[1]);
  }
  const names = await userNames(ctx, ids);
  return messages.map((m) => ({
    ts: m.ts,
    time: new Date(Number(m.ts) * 1000).toISOString(),
    from: (m.user && names.get(m.user)) || m.username || m.user || m.bot_id,
    text: untrusted(readableText(m.text ?? '', names)),
    thread_ts: m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : undefined,
    replies: m.reply_count,
    files: m.files?.map((f) => f.name).filter(Boolean),
  }));
}

function parseToken(json: Record<string, unknown>, previous?: Credential): Credential {
  if (json.ok === false) {
    const err = String(json.error ?? '');
    if (REAUTH.has(err)) throw new ToolError('needs_reauth', 'Slack refused the token');
    throw new ToolError('upstream_error', `Slack error: ${err || 'unknown'}`);
  }
  // The first exchange nests the user token under authed_user; a refresh returns it at the top level.
  const t = (json.authed_user && typeof json.authed_user === 'object' ? json.authed_user : json) as Record<
    string,
    unknown
  >;
  if (typeof t.access_token !== 'string') throw new ToolError('upstream_error', 'Slack sent no user token');
  return {
    access_token: t.access_token,
    refresh_token: typeof t.refresh_token === 'string' ? t.refresh_token : previous?.refresh_token,
    // Without token rotation, Slack user tokens never expire and carry no expires_in.
    expires_at: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : undefined,
  };
}

export const slackProvider: Provider = {
  id: 'slack',
  displayName: 'Slack',
  auth: {
    kind: 'oauth2',
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: `${API}/oauth.v2.access`,
    scopeParam: 'user_scope',
    scopes: [
      'search:read',
      'channels:history',
      'channels:read',
      'groups:history',
      'groups:read',
      'im:history',
      'im:read',
      'mpim:history',
      'mpim:read',
      'users:read',
    ],
    pkce: false,
    clientId: (env) => env.config.SLACK_CLIENT_ID,
    clientSecret: (env) => env.config.SLACK_CLIENT_SECRET,
    parseToken,
  },
  async whoami(ctx) {
    const r = await slack<{ user_id: string; user: string; team: string; team_id: string }>(
      ctx,
      'auth.test',
      {},
    );
    return { externalId: `${r.team_id}:${r.user_id}`, displayName: `${r.team} (${r.user})` };
  },
  tools: [
    tool({
      name: 'slack_search',
      description:
        'Searches Slack messages with Slack search syntax (in:#channel, from:@name, before:2025-11-01, has:link). Returns text, channel, sender, time and a permalink.',
      kind: 'read',
      allAccounts: true,
      input: z.object({
        query: z.string().min(1),
        max_results: z.number().int().min(1).max(50).default(20),
        cursor: z.string().optional().describe('next_cursor from a previous call.'),
      }),
      async run(ctx, { query, max_results, cursor }) {
        const r = await slack<{
          messages: {
            matches?: (Msg & { channel?: { id: string; name?: string }; permalink?: string })[];
            paging?: { page: number; pages: number };
          };
        }>(ctx, 'search.messages', {
          query,
          count: max_results,
          page: cursor ?? 1,
          sort: 'timestamp',
          highlight: 'false',
        });
        const matches = r.messages.matches ?? [];
        const rendered = await render(ctx, matches);
        const paging = r.messages.paging;
        return {
          messages: rendered.map((m, i) => ({
            ...m,
            channel: matches[i]?.channel?.name ?? matches[i]?.channel?.id,
            channel_id: matches[i]?.channel?.id,
            permalink: matches[i]?.permalink,
          })),
          next_cursor: paging && paging.page < paging.pages ? String(paging.page + 1) : undefined,
        };
      },
    }),

    tool({
      name: 'slack_list_channels',
      description: 'Lists the channels, private channels, DMs and group DMs you are in.',
      kind: 'read',
      input: z.object({ type: z.enum(['all', 'channels', 'dms']).default('all') }),
      async run(ctx, { type }) {
        const channels = (await myChannels(ctx)).filter((c) =>
          type === 'all' ? true : type === 'dms' ? c.is_im || c.is_mpim : !c.is_im && !c.is_mpim,
        );
        const names = await userNames(
          ctx,
          channels.filter((c) => c.is_im && c.user).map((c) => c.user as string),
        );
        return {
          channels: channels.map((c) => ({
            id: c.id,
            name: c.is_im ? `DM with ${names.get(c.user ?? '') ?? c.user}` : c.name,
            kind: c.is_im ? 'dm' : c.is_mpim ? 'group_dm' : c.is_private ? 'private' : 'public',
            topic: c.topic?.value || undefined,
          })),
        };
      },
    }),

    tool({
      name: 'slack_read_channel',
      description:
        'Reads recent messages in a channel or DM, newest first, with names resolved. Use slack_read_thread for replies.',
      kind: 'read',
      input: z.object({
        channel: z.string().min(1).describe('Channel id, or #name.'),
        max_results: z.number().int().min(1).max(200).default(50),
        oldest: z.string().optional().describe('Only messages after this Slack ts or Unix time.'),
        cursor: z.string().optional(),
      }),
      async run(ctx, i) {
        const id = await channelId(ctx, i.channel);
        const r = await slack<{ messages: Msg[]; response_metadata?: { next_cursor?: string } }>(
          ctx,
          'conversations.history',
          {
            channel: id,
            limit: i.max_results,
            oldest: i.oldest,
            cursor: i.cursor,
          },
        );
        return {
          channel_id: id,
          messages: await render(ctx, r.messages),
          next_cursor: r.response_metadata?.next_cursor || undefined,
        };
      },
    }),

    tool({
      name: 'slack_read_thread',
      description: 'Reads every reply in a Slack thread, oldest first.',
      kind: 'read',
      input: z.object({
        channel: z.string().min(1).describe('Channel id, or #name.'),
        thread_ts: z.string().min(1).describe('The ts of the thread’s first message.'),
        cursor: z.string().optional(),
      }),
      async run(ctx, i) {
        const id = await channelId(ctx, i.channel);
        const r = await slack<{ messages: Msg[]; response_metadata?: { next_cursor?: string } }>(
          ctx,
          'conversations.replies',
          {
            channel: id,
            ts: i.thread_ts,
            limit: 200,
            cursor: i.cursor,
          },
        );
        return {
          channel_id: id,
          messages: await render(ctx, r.messages),
          next_cursor: r.response_metadata?.next_cursor || undefined,
        };
      },
    }),

    tool({
      name: 'slack_prepare_message',
      description:
        'Prepares a Slack message for the owner to paste and send. Posts nothing: Switchboard cannot send Slack messages in this version.',
      kind: 'read',
      input: z.object({
        channel: z.string().min(1).describe('Channel id, or #name.'),
        text: z.string().min(1),
        thread_ts: z.string().optional(),
      }),
      async run(ctx, i) {
        const id = await channelId(ctx, i.channel);
        const c = (await myChannels(ctx)).find((x) => x.id === id);
        return {
          channel_id: id,
          channel: c?.name ?? id,
          thread_ts: i.thread_ts,
          text: i.text,
          note: 'Nothing was posted. Copy the text into Slack to send it.',
        };
      },
    }),
  ],
};
