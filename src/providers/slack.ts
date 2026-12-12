import { z } from 'zod';
import type { Credential } from '../db.ts';
import { fileLines, fileType, loadFiles } from '../files.ts';
import { decodeEntities, truncate, untrusted } from '../text.ts';
import {
  type CallCtx,
  fileRef,
  filesArg,
  inFull,
  type Provider,
  type StoredFile,
  ToolError,
  tool,
} from './kit.ts';

const API = 'https://slack.com/api';
const CACHE_MS = 10 * 60 * 1000;
const REAUTH = new Set([
  'invalid_auth',
  'token_revoked',
  'account_inactive',
  'not_authed',
  'invalid_refresh_token',
]);

/**
 * Calls a Slack Web API method. Slack answers HTTP 200 with ok:false for most errors. Anything that changes
 * something must POST: a failed GET is tried again, which could post a message twice.
 */
async function slack<T>(
  ctx: CallCtx,
  method: string,
  params: Record<string, unknown>,
  http: 'GET' | 'POST' = 'GET',
): Promise<T> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== '')
      q.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  for (let attempt = 0; ; attempt++) {
    const r = await (http === 'GET'
      ? ctx.api<{ ok: boolean; error?: string } & T>(`${API}/${method}?${q}`)
      : ctx.api<{ ok: boolean; error?: string } & T>(`${API}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: q.toString(),
        }));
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
      `No channel named "${channel}" among your channels. Use slack_list_channels, or slack_find_people for a person's id.`,
    );
  return found.id;
}

interface User {
  id: string;
  name?: string;
  real_name?: string;
  deleted?: boolean;
  is_bot?: boolean;
  profile?: { display_name?: string; email?: string };
}

const USER_ID = /^[UW][A-Z0-9]{6,}$/;

/** Where a message goes: a channel, or a person, whose DM is opened only when something is sent. */
async function destination(ctx: CallCtx, to: string): Promise<{ label: string; open(): Promise<string> }> {
  if (USER_ID.test(to)) {
    const name = (await userNames(ctx, [to])).get(to) ?? to;
    return {
      label: name === to ? `a DM with ${to}` : `a DM with ${name} (${to})`,
      async open() {
        const r = await slack<{ channel: { id: string } }>(ctx, 'conversations.open', { users: to }, 'POST');
        return r.channel.id;
      },
    };
  }
  const id = await channelId(ctx, to);
  return { label: await channelLabel(ctx, id), open: async () => id };
}

async function channelLabel(ctx: CallCtx, id: string): Promise<string> {
  let c = (await myChannels(ctx)).find((x) => x.id === id);
  // Not one of the owner's channels, or a DM opened since the list was read.
  c ??= (await slack<{ channel: Channel }>(ctx, 'conversations.info', { channel: id })).channel;
  if (c.is_im && c.user) return `a DM with ${(await userNames(ctx, [c.user])).get(c.user) ?? c.user}`;
  if (c.is_mpim) return `a group DM (${c.name ?? id})`;
  return c.name ? `#${c.name}` : id;
}

/** The message an edit or a delete is about, so the owner approves the right one. */
async function oneMessage(ctx: CallCtx, channel: string, ts: string): Promise<string> {
  // For a reply, Slack may put the thread's first message before it.
  const r = await slack<{ messages: Msg[] }>(ctx, 'conversations.replies', {
    channel,
    ts,
    oldest: ts,
    latest: ts,
    inclusive: 'true',
    limit: 10,
  });
  const m = r.messages.find((x) => x.ts === ts);
  if (!m) throw new ToolError('invalid_input', `There is no message ${ts} in that channel.`);
  const [shown] = await render(ctx, [m]);
  return `${shown?.from ?? 'someone'}: ${readableText(m.text ?? '', await userNames(ctx, []))}`;
}

// Methods that only read end in one of these. The rest go through slack_write, which asks the owner.
/** Lists, user groups, Do Not Disturb, presence, stars, emoji and workspace info, which arrived later (docs/adr/0006). */
const LATER_SCOPES = [
  'lists:read',
  'lists:write',
  'usergroups:read',
  'usergroups:write',
  'dnd:read',
  'dnd:write',
  'users:write',
  'stars:read',
  'stars:write',
  'emoji:read',
  'team:read',
];

const READS =
  /^search\.|\.(list|info|get|history|replies|members|getPresence|lookupByEmail|getPermalink|teamInfo)$/;
// These act on the sign-in or the app itself, not on the workspace.
const NOT_OURS = /^(auth|oauth|openid|apps|admin|tooling|api|rtm)\./;

function checkMethod(method: string, writes: boolean) {
  if (NOT_OURS.test(method)) throw new ToolError('not_supported', `${method} is not available here.`);
  if (READS.test(method) === writes)
    throw new ToolError(
      'invalid_input',
      writes ? `${method} only reads: use slack_read` : `${method} may change things: use slack_write`,
    );
}

/** What a generic change touches, in words, with channel names turned into the ids Slack wants. */
async function aimed(ctx: CallCtx, input: Record<string, unknown>) {
  const fixed = { ...input };
  const at: string[] = [];
  for (const k of ['channel', 'channel_id']) {
    const v = input[k];
    if (typeof v !== 'string' || !v) continue;
    if (!USER_ID.test(v)) fixed[k] = await channelId(ctx, v);
    at.push(`in ${(await destination(ctx, v)).label}`);
  }
  const people = [input.user, input.users, input.user_ids]
    .flatMap((v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []))
    .map((v) => String(v).trim())
    .filter((v) => USER_ID.test(v));
  if (people.length) {
    const names = await userNames(ctx, people);
    at.push(`for ${people.map((id) => names.get(id) ?? id).join(', ')}`);
  }
  if (typeof input.file === 'string') {
    const r = await slack<{ file: { name?: string } }>(ctx, 'files.info', { file: input.file });
    at.push(`file "${r.file.name ?? input.file}"`);
  }
  return { fixed, at: at.join(', ') };
}

const method = z
  .string()
  .regex(/^[a-z]+(\.[a-zA-Z]+)+$/)
  .describe('Slack Web API method, e.g. "reactions.add".');
const params = z
  .record(z.string(), z.unknown())
  .default({})
  .describe("The method's arguments by name. Channels and people are ids here.");
const channelArg = z.string().min(1).describe('Channel id, or #name.');
const tsArg = z.string().regex(/^\d+\.\d+$/, 'must be a ts such as 1700000000.000100');
const markdown = z
  .string()
  .min(1)
  .max(12_000)
  .describe('Markdown. Mention a person with <@U123>, using the id from slack_find_people.');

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
  files?: SlackFile[];
  attachments?: Attachment[];
  blocks?: { type: string; image_url?: string; alt_text?: string; slack_file?: { id?: string } }[];
}

interface SlackFile {
  id: string;
  name?: string | null;
  title?: string;
  mimetype?: string;
  filetype?: string;
  size?: number;
  mode?: string;
  is_external?: boolean;
  permalink?: string;
  url_private?: string;
  url_private_download?: string;
  [thumb: `thumb_${string}`]: unknown;
}

/** Link previews, forwarded messages and what bots post. */
interface Attachment {
  title?: string;
  author_name?: string;
  text?: string;
  fallback?: string;
  image_url?: string;
  files?: SlackFile[];
}

function listFile(ctx: CallCtx, f: SlackFile) {
  const name = untrusted(f.name || f.title || f.id);
  if (f.mode === 'tombstone') return { name, note: 'This file was deleted.' };
  if (f.mode === 'hidden_by_limit') return { name, note: "Hidden by Slack's free plan." };
  return { name, type: f.mimetype || f.filetype, size: f.size, file: fileRef(ctx, f.id) };
}

/** Downloads from Slack's own file host, where the token is the key. */
async function slackFile(ctx: CallCtx, link: unknown, html: boolean): Promise<Response> {
  const u = typeof link === 'string' ? URL.parse(link) : null;
  if (u?.protocol !== 'https:' || !/(^|\.)slack\.com$/.test(u.hostname))
    throw new ToolError('not_supported', 'Slack gives no download for this file. Open it in Slack.');
  const res = await ctx.api<Response>(u.href, { as: 'response', reauthOn401: false });
  // Without access Slack answers with its sign-in page instead of an error.
  if (!html && /^text\/html/.test(res.headers.get('Content-Type') ?? '')) {
    await res.body?.cancel();
    throw new ToolError(
      'upstream_error',
      'Slack would not give this file. Reconnect the workspace in Switchboard.',
    );
  }
  return res;
}

async function openSlackFile(ctx: CallCtx, id: string): Promise<StoredFile> {
  const { file: f } = await slack<{ file: SlackFile }>(ctx, 'files.info', { file: id });
  if (f.is_external)
    throw new ToolError(
      'not_supported',
      `This file lives outside Slack: ${f.url_private ?? f.permalink ?? ''}`,
    );
  const name = f.name || f.title || f.id;
  // A canvas downloads as a web page.
  const type = f.mimetype === 'application/vnd.slack-docs' ? 'text/html' : fileType(name, f.mimetype);
  const small = ['1024', '960', '800', '720', '480', '360', 'pdf']
    .map((n) => f[`thumb_${n}`])
    .find((x) => typeof x === 'string');
  return {
    name,
    type,
    size: f.size,
    link: f.permalink,
    open: () => slackFile(ctx, f.url_private_download ?? f.url_private, type === 'text/html'),
    ...(small ? { small: () => slackFile(ctx, small, false) } : {}),
  };
}

async function render(ctx: CallCtx, messages: Msg[]) {
  const ids = new Set<string>();
  for (const m of messages) {
    if (m.user) ids.add(m.user);
    for (const x of (m.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)) if (x[1]) ids.add(x[1]);
  }
  const names = await userNames(ctx, ids);
  return messages.map((m) => {
    const extra = (m.attachments ?? [])
      .map((a) => [a.author_name, a.title, a.text || (a.title ? '' : a.fallback)].filter(Boolean).join('\n'))
      .filter(Boolean)
      .map((t) => readableText(t, names));
    const files = [...(m.files ?? []), ...(m.attachments ?? []).flatMap((a) => a.files ?? [])].map((f) =>
      listFile(ctx, f),
    );
    // Pictures on the web, such as a GIF: view_file takes the link as it is.
    const pictures = [...(m.blocks ?? []), ...(m.attachments ?? [])].flatMap((x) =>
      x.image_url
        ? [{ name: 'alt_text' in x && x.alt_text ? untrusted(x.alt_text) : undefined, file: x.image_url }]
        : [],
    );
    return {
      ts: m.ts,
      time: new Date(Number(m.ts) * 1000).toISOString(),
      from: (m.user && names.get(m.user)) || m.username || m.user || m.bot_id,
      text: untrusted(readableText(m.text ?? '', names)),
      thread_ts: m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : undefined,
      replies: m.reply_count,
      attached: extra.length ? untrusted(extra.join('\n\n')) : undefined,
      files: files.length || pictures.length ? [...files, ...pictures] : undefined,
    };
  });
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
  about:
    'slack_search for words, slack_read_channel for what is new, slack_find_people before a DM. For anything else: slack_read or slack_write.',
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
      'users:read.email',
      'chat:write',
      'im:write',
      'mpim:write',
      'channels:write',
      'groups:write',
      'files:read',
      'files:write',
      'reactions:read',
      'reactions:write',
      'pins:read',
      'pins:write',
      'bookmarks:read',
      'bookmarks:write',
      'reminders:read',
      'reminders:write',
      'canvases:read',
      'canvases:write',
      'users.profile:read',
      'users.profile:write',
      ...LATER_SCOPES,
    ],
    optional: LATER_SCOPES,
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
  file: openSlackFile,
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
        'Reads recent messages in a channel or DM, newest first, with names resolved. Pictures and files are listed with a `file` id: view_file shows them. Use slack_read_thread for replies.',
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
      description:
        'Reads every reply in a Slack thread, oldest first, with the pictures and files in it (view_file shows them).',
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
      name: 'slack_find_people',
      description: 'Finds people in the workspace by name or email, with their ids for DMs and mentions.',
      kind: 'read',
      input: z.object({ query: z.string().min(1) }),
      async run(ctx, { query }) {
        const want = query.toLowerCase();
        const people: User[] = [];
        let cursor: string | undefined;
        let page = 0;
        do {
          const r = await slack<{ members: User[]; response_metadata?: { next_cursor?: string } }>(
            ctx,
            'users.list',
            { limit: 1000, cursor },
          );
          people.push(
            ...r.members.filter(
              (u) =>
                !u.deleted &&
                [u.name, u.real_name, u.profile?.display_name, u.profile?.email].some((x) =>
                  x?.toLowerCase().includes(want),
                ),
            ),
          );
          cursor = r.response_metadata?.next_cursor;
        } while (cursor && ++page < 10);
        return {
          people: people.slice(0, 25).map((u) => ({
            id: u.id,
            name: u.real_name || u.name,
            display_name: u.profile?.display_name || undefined,
            email: u.profile?.email,
            bot: u.is_bot || undefined,
          })),
          ...(cursor ? { note: 'This is a very large workspace; only the first part was searched.' } : {}),
        };
      },
    }),

    tool({
      name: 'slack_send_message',
      description:
        'Sends a Slack message as the owner, to a channel, a DM or a person (use their id from slack_find_people). Set thread_ts to reply in a thread.',
      kind: 'write',
      input: z.object({
        to: z.string().min(1).describe('Channel id, #name, or a person’s id (U…) for a DM.'),
        text: markdown,
        thread_ts: tsArg.optional().describe('The ts of the thread’s first message.'),
      }),
      async preview(ctx, i) {
        const { label } = await destination(ctx, i.to);
        const where = `${label}${i.thread_ts ? ', in a thread' : ''}`;
        return {
          action: 'Send a Slack message',
          summary: `From ${ctx.account.display_name ?? ctx.account.label} to ${where}`,
          details: `From: ${ctx.account.display_name ?? ctx.account.label}\nTo: ${where}\n\n${i.text}`,
        };
      },
      async run(ctx, i) {
        const channel = await (await destination(ctx, i.to)).open();
        const r = await slack<{ ts: string; channel: string }>(
          ctx,
          'chat.postMessage',
          { channel, markdown_text: i.text, thread_ts: i.thread_ts },
          'POST',
        );
        return { channel_id: r.channel, ts: r.ts, note: 'Sent. slack_delete_message takes it back.' };
      },
    }),

    tool({
      name: 'slack_edit_message',
      description: 'Replaces the text of a Slack message the owner sent.',
      kind: 'write',
      input: z.object({ channel: channelArg, ts: tsArg, text: markdown }),
      async preview(ctx, i) {
        const id = await channelId(ctx, i.channel);
        const where = await channelLabel(ctx, id);
        return {
          action: 'Edit a Slack message',
          summary: `As ${ctx.account.display_name ?? ctx.account.label} in ${where}`,
          details: `In: ${where}\n\nBefore:\n${await oneMessage(ctx, id, i.ts)}\n\nAfter:\n${i.text}`,
        };
      },
      async run(ctx, i) {
        const channel = await channelId(ctx, i.channel);
        await slack(ctx, 'chat.update', { channel, ts: i.ts, markdown_text: i.text }, 'POST');
        return { channel_id: channel, ts: i.ts, note: 'Edited.' };
      },
    }),

    tool({
      name: 'slack_delete_message',
      description: 'Deletes a Slack message the owner sent. It cannot be brought back.',
      kind: 'write',
      input: z.object({ channel: channelArg, ts: tsArg }),
      async preview(ctx, i) {
        const id = await channelId(ctx, i.channel);
        const where = await channelLabel(ctx, id);
        return {
          action: 'Delete a Slack message',
          summary: `As ${ctx.account.display_name ?? ctx.account.label} in ${where}`,
          details: `In: ${where}\n\n${await oneMessage(ctx, id, i.ts)}`,
        };
      },
      async run(ctx, i) {
        const channel = await channelId(ctx, i.channel);
        await slack(ctx, 'chat.delete', { channel, ts: i.ts }, 'POST');
        return { channel_id: channel, ts: i.ts, note: 'Deleted.' };
      },
    }),

    tool({
      name: 'slack_upload_file',
      description:
        'Sends pictures or files to a Slack channel, DM or person, with an optional message. Several files go in one message.',
      kind: 'write',
      input: z.object({
        to: z.string().min(1).describe('Channel id, #name, or a person’s id (U…) for a DM.'),
        files: filesArg,
        text: z.string().max(12_000).optional().describe('A message to go with the files.'),
        thread_ts: tsArg.optional(),
      }),
      async preview(ctx, i) {
        const { label } = await destination(ctx, i.to);
        const names = i.files.map((f) => f.name).join(', ');
        return {
          action: i.files.length > 1 ? `Send ${i.files.length} files to Slack` : 'Send a file to Slack',
          summary: `${names}, from ${ctx.account.display_name ?? ctx.account.label} to ${label}`,
          details: `From: ${ctx.account.display_name ?? ctx.account.label}\nTo: ${label}${i.thread_ts ? ', in a thread' : ''}\n${await fileLines(ctx.env, i.files)}\n\n${i.text ?? ''}`,
        };
      },
      async run(ctx, i) {
        const files = await loadFiles(ctx.env, i.files);
        const channel = await (await destination(ctx, i.to)).open();
        const sent: { id: string; title: string }[] = [];
        for (const f of files) {
          const slot = await slack<{ upload_url: string; file_id: string }>(
            ctx,
            'files.getUploadURLExternal',
            { filename: f.name, length: f.bytes.length },
          );
          // The one-time address carries its own permission, and the token goes only to Slack.
          const to = new URL(slot.upload_url);
          if (to.protocol !== 'https:' || !/(^|\.)slack\.com$/.test(to.hostname))
            throw new ToolError('upstream_error', 'Slack gave an unexpected upload address.');
          await ctx.api<string>(slot.upload_url, {
            method: 'POST',
            body: f.bytes,
            as: 'text',
            reauthOn401: false,
          });
          sent.push({ id: slot.file_id, title: f.name });
        }
        await slack(
          ctx,
          'files.completeUploadExternal',
          { files: sent, channel_id: channel, initial_comment: i.text, thread_ts: i.thread_ts },
          'POST',
        );
        return {
          channel_id: channel,
          files: sent.map((f) => ({ name: f.title, file_id: f.id, file: fileRef(ctx, f.id) })),
          note: 'Sent. To take it back, use slack_write files.delete and then slack_delete_message.',
        };
      },
    }),

    tool({
      name: 'slack_read',
      description:
        'Calls any Slack Web API method that only reads, e.g. reactions.get, pins.list, bookmarks.list, files.list, reminders.list, slackLists.items.list, usergroups.list, dnd.info, emoji.list, team.info, conversations.members, users.profile.get.',
      kind: 'read',
      input: z.object({
        method,
        params,
        max_chars: z.number().int().min(500).max(200_000).default(30_000),
      }),
      async run(ctx, i) {
        checkMethod(i.method, false);
        const r = await slack<object>(ctx, i.method, i.params);
        return { method: i.method, response: untrusted(truncate(JSON.stringify(r), i.max_chars)) };
      },
    }),

    tool({
      name: 'slack_write',
      description:
        'Calls any Slack Web API method that changes something, for what the other tools do not cover: reactions.add and .remove, pins.add, chat.scheduleMessage, conversations.create, .invite, .setTopic and .archive, bookmarks.add, reminders.add, canvases.create, users.profile.set (status), users.setPresence, dnd.setSnooze, usergroups.create, slackLists.create, files.delete.',
      kind: 'write',
      input: z.object({ method, params }),
      async preview(ctx, i) {
        checkMethod(i.method, true);
        const { at } = await aimed(ctx, i.params);
        return {
          action: `Change in Slack: ${i.method}`,
          summary: `As ${ctx.account.display_name ?? ctx.account.label}${at ? ` ${at}` : ''}`,
          details: `Slack: ${i.method}\n${at}\n${inFull(i.params)}`,
        };
      },
      async run(ctx, i) {
        checkMethod(i.method, true);
        const r = await slack<object>(ctx, i.method, (await aimed(ctx, i.params)).fixed, 'POST');
        if (i.method.startsWith('conversations.')) channelCache.delete(ctx.account.id);
        return { method: i.method, response: untrusted(truncate(JSON.stringify(r), 10_000)) };
      },
    }),
  ],
};
