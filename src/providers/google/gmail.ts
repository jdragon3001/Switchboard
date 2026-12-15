import { z } from 'zod';
import { fromB64 } from '../../crypto.ts';
import { fileLines, fileType, type LoadedFile, loadFiles } from '../../files.ts';
import {
  b64Lines,
  b64Utf8,
  b64urlDecodeUtf8,
  b64urlEncodeUtf8,
  decodeEntities,
  headerName,
  htmlToText,
  truncate,
  untrusted,
} from '../../text.ts';
import { type CallCtx, type FileArg, fileRef, filesArg, type StoredFile, ToolError, tool } from '../kit.ts';
import { addresses, answersFrom, fileSent, prepareFolder } from './folders.ts';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const UPLOAD = 'https://gmail.googleapis.com/upload/gmail/v1/users/me';
const MAX_ATTACHED = 18_000_000; // 25 MB once encoded, which is Gmail's limit

interface Header {
  name: string;
  value: string;
}
interface Part {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: Header[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: Part[];
}
interface Message {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: Part;
}

const header = (m: Message | Part | undefined, name: string) => {
  const headers = (m && 'payload' in m ? m.payload?.headers : (m as Part | undefined)?.headers) ?? [];
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
};

const maxChars = z
  .number()
  .int()
  .min(500)
  .max(200_000)
  .default(20_000)
  .describe('Cut the text after this many characters.');

/** Walks a MIME tree: prefers text/plain, falls back to HTML, and collects the attachments. */
export function messageBody(payload: Part | undefined): { text: string; attachments: Part[] } {
  let plain = '';
  let html = '';
  const attachments: Part[] = [];
  const walk = (p: Part) => {
    // A picture inside the text can come without a name.
    if (p.body?.attachmentId || (p.filename && p.body?.size)) {
      attachments.push(p);
      return;
    }
    const data = p.body?.data;
    if (data && p.mimeType === 'text/plain' && !plain) plain = b64urlDecodeUtf8(data);
    if (data && p.mimeType === 'text/html' && !html) html = b64urlDecodeUtf8(data);
    for (const c of p.parts ?? []) walk(c);
  };
  if (payload) walk(payload);
  return { text: (plain || htmlToText(html)).replace(/\r\n/g, '\n').trim(), attachments };
}

function summary(m: Message) {
  return {
    id: m.id,
    thread_id: m.threadId,
    from: header(m, 'From'),
    to: header(m, 'To'),
    subject: header(m, 'Subject'),
    date: header(m, 'Date'),
    unread: m.labelIds?.includes('UNREAD') ?? false,
  };
}

const partName = (p: Part) =>
  p.filename ||
  `${p.mimeType?.startsWith('image/') ? 'picture' : 'file'}.${p.mimeType?.split('/')[1] ?? 'bin'}`;

/** An attachment by "<message id>/<part id>": Gmail's own attachment ids change on every read. */
export async function openAttachment(ctx: CallCtx, id: string): Promise<StoredFile> {
  const [message = '', partId = ''] = id.split('/');
  const base = `${API}/messages/${encodeURIComponent(message)}`;
  const m = await ctx.api<Message>(`${base}?format=full`);
  const p = messageBody(m.payload).attachments.find((x) => x.partId === partId);
  if (!p) throw new ToolError('invalid_input', 'That email has no such attachment.');
  return {
    name: partName(p),
    type: fileType(partName(p), p.mimeType),
    size: p.body?.size,
    async open() {
      const data =
        p.body?.data ??
        (
          await ctx.api<{ data: string }>(
            `${base}/attachments/${encodeURIComponent(p.body?.attachmentId ?? '')}`,
          )
        ).data;
      return new Response(fromB64(data));
    },
  };
}

function readable(ctx: CallCtx, m: Message, max: number) {
  const { text, attachments } = messageBody(m.payload);
  return {
    ...summary(m),
    cc: header(m, 'Cc') || undefined,
    labels: m.labelIds,
    attachments: attachments.map((p) => ({
      name: untrusted(partName(p)),
      type: fileType(partName(p), p.mimeType),
      size: p.body?.size,
      file: fileRef(ctx, `gmail/${m.id}/${p.partId}`),
    })),
    body: untrusted(truncate(text, max)),
  };
}

const NO_CRLF = /^[^\r\n]*$/;
const USEFUL_SYSTEM_LABELS = new Set([
  'INBOX',
  'SENT',
  'DRAFT',
  'STARRED',
  'IMPORTANT',
  'UNREAD',
  'SPAM',
  'TRASH',
]);

export const gmailTools = [
  tool({
    name: 'gmail_search',
    description:
      'Searches Gmail with Gmail query syntax (from:, to:, subject:, after:2025/10/01, has:attachment, is:unread, label:). Returns id, sender, subject, date and snippet for each message.',
    kind: 'read',
    allAccounts: true,
    input: z.object({
      query: z.string().describe('Gmail search query, e.g. "invoice after:2025/10/01".'),
      // Each result costs one request, and Workers' free plan allows 50 per call (across all accounts).
      max_results: z.number().int().min(1).max(20).default(10),
      cursor: z.string().optional().describe('next_cursor from a previous call.'),
    }),
    async run(ctx, { query, max_results, cursor }) {
      const q = new URLSearchParams({ q: query, maxResults: String(max_results) });
      if (cursor) q.set('pageToken', cursor);
      const list = await ctx.api<{ messages?: { id: string }[]; nextPageToken?: string }>(
        `${API}/messages?${q}`,
      );
      const meta =
        'format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date';
      const messages = await Promise.all(
        (list.messages ?? []).map((m) => ctx.api<Message>(`${API}/messages/${m.id}?${meta}`)),
      );
      return {
        messages: messages.map((m) => ({
          ...summary(m),
          snippet: untrusted(decodeEntities(m.snippet ?? '')),
        })),
        next_cursor: list.nextPageToken,
      };
    },
  }),

  tool({
    name: 'gmail_read_message',
    description:
      'Reads one Gmail message as plain text, with its headers and attachments. view_file shows an attachment by its `file` id.',
    kind: 'read',
    input: z.object({ message_id: z.string().min(1), max_chars: maxChars }),
    async run(ctx, { message_id, max_chars }) {
      const m = await ctx.api<Message>(`${API}/messages/${encodeURIComponent(message_id)}?format=full`);
      return readable(ctx, m, max_chars);
    },
  }),

  tool({
    name: 'gmail_read_thread',
    description: 'Reads a whole Gmail thread in order, oldest first, as plain text.',
    kind: 'read',
    input: z.object({ thread_id: z.string().min(1), max_chars: maxChars }),
    async run(ctx, { thread_id, max_chars }) {
      const t = await ctx.api<{ id: string; messages?: Message[] }>(
        `${API}/threads/${encodeURIComponent(thread_id)}?format=full`,
      );
      const messages = t.messages ?? [];
      const each = Math.max(500, Math.floor(max_chars / Math.max(messages.length, 1)));
      return { thread_id: t.id, messages: messages.map((m) => readable(ctx, m, each)) };
    },
  }),

  tool({
    name: 'gmail_list_labels',
    description: 'Lists Gmail labels, with total and unread counts for the inbox and your own labels.',
    kind: 'read',
    input: z.object({}),
    async run(ctx) {
      const all =
        (await ctx.api<{ labels?: { id: string; name: string; type: string }[] }>(`${API}/labels`)).labels ??
        [];
      const labels = all.filter((l) => l.type === 'user' || USEFUL_SYSTEM_LABELS.has(l.id));
      // Counts need one request per label, so only the inbox and the first 25 of your own labels get them.
      const counted = labels.filter((l) => l.id === 'INBOX' || l.type === 'user').slice(0, 26);
      const details = await Promise.all(
        counted.map((l) =>
          ctx.api<{ id: string; messagesTotal?: number; messagesUnread?: number }>(
            `${API}/labels/${encodeURIComponent(l.id)}`,
          ),
        ),
      );
      const byId = new Map(details.map((d) => [d.id, d]));
      return {
        labels: labels.map((l) => ({
          id: l.id,
          name: l.name,
          type: l.type,
          total: byId.get(l.id)?.messagesTotal,
          unread: byId.get(l.id)?.messagesUnread,
        })),
      };
    },
  }),

  tool({
    name: 'gmail_create_draft',
    description:
      'Creates a Gmail draft, or a reply draft in an existing thread when reply_to_message_id is set. Never sends anything: the draft waits in Drafts for the owner to review and send.',
    kind: 'draft',
    input: z.object({
      to: z
        .string()
        .regex(NO_CRLF)
        .optional()
        .describe('Recipients, comma-separated. For a reply, defaults to the sender.'),
      cc: z.string().regex(NO_CRLF).optional(),
      subject: z
        .string()
        .regex(NO_CRLF)
        .optional()
        .describe('For a reply, defaults to "Re: <original subject>".'),
      body: z.string().describe('Plain-text body.'),
      reply_to_message_id: z.string().optional().describe('Gmail message id to reply to.'),
      files: filesArg.optional().describe('Files to attach, up to 18 MB together.'),
      from: z
        .string()
        .regex(NO_CRLF)
        .optional()
        .describe(
          'Send-as address (list_accounts shows them): pick the one that fits the email. Left out, a reply goes from the address written to, a new email from the default.',
        ),
    }),
    async run(ctx, input) {
      return createDraft(ctx, input);
    },
  }),

  tool({
    name: 'gmail_send',
    description:
      'Sends an email, or a reply in an existing thread when reply_to_message_id is set. It goes out from this account straight away (or after the owner approves, in ask mode).',
    kind: 'write',
    input: z.object({
      to: z
        .string()
        .regex(NO_CRLF)
        .optional()
        .describe('Recipients, comma-separated. For a reply, defaults to the sender.'),
      cc: z.string().regex(NO_CRLF).optional(),
      subject: z
        .string()
        .regex(NO_CRLF)
        .optional()
        .describe('For a reply, defaults to "Re: <original subject>".'),
      body: z.string().describe('Plain-text body.'),
      reply_to_message_id: z.string().optional().describe('Gmail message id to reply to.'),
      files: filesArg.optional().describe('Files to attach, up to 18 MB together.'),
      from: z
        .string()
        .regex(NO_CRLF)
        .optional()
        .describe(
          'Send-as address (list_accounts shows them): pick the one that fits the email. Left out, a reply goes from the address written to, a new email from the default.',
        ),
      folder: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          'Gmail folder for this email, made if needed, to keep a project such as outreach out of the inbox. Everything these recipients send from then on also goes there and skips the inbox. Pass it again on each reply in that folder.',
        ),
    }),
    async preview(ctx, input) {
      const { to, subject, from } = await compose(ctx, input);
      const people = input.folder ? answersFrom(ctx, `${to},${input.cc ?? ''}`) : [];
      return {
        action: 'Send an email',
        summary: `From ${sender(ctx, from)} to ${to} · ${subject ?? '(no subject)'}`,
        details: `From: ${sender(ctx, from)}\nTo: ${to}${input.cc ? `\nCc: ${input.cc}` : ''}\nSubject: ${subject ?? ''}${input.folder ? `\nFolder: ${input.folder}. From now on, mail from ${people.join(', ')} goes there and skips the inbox.` : ''}${input.files ? `\n${await fileLines(ctx.env, input.files)}` : ''}\n\n${input.body}`,
      };
    },
    async run(ctx, input) {
      const { to, subject, mime, threadId, from } = await compose(ctx, input);
      const folder = input.folder && (await prepareFolder(ctx, input.folder, `${to},${input.cc ?? ''}`));
      const sent = await submit<{ id: string; threadId: string }>(
        ctx,
        'messages/send',
        await mime(),
        threadId,
      );
      const filed = folder && (await fileSent(ctx, sent.id, folder));
      const note =
        filed === false ? 'Sent, but it could not be put in the folder. Do not send it again.' : 'Sent.';
      return {
        message_id: sent.id,
        thread_id: sent.threadId,
        from: sender(ctx, from),
        to,
        subject,
        folder: input.folder,
        note,
      };
    },
  }),
];

type Compose = { to?: string; cc?: string; subject?: string; body: string; from?: string } & {
  reply_to_message_id?: string;
  files?: FileArg[];
};

const word = (t: string) => `=?UTF-8?B?${b64Utf8(t)}?=`;

function attachment(f: LoadedFile): string {
  return [
    `Content-Type: ${f.type}; name="${word(f.name)}"`,
    `Content-Disposition: attachment; ${headerName(f.name)}`,
    'Content-Transfer-Encoding: base64',
    '',
    b64Lines(f.bytes),
  ].join('\r\n');
}

/** Hands Gmail a finished message. One with files goes as an upload, which takes far more than the JSON form. */
function submit<T>(
  ctx: CallCtx,
  to: 'messages/send' | 'drafts',
  mime: string,
  threadId?: string,
): Promise<T> {
  const about = (m: object) => JSON.stringify(to === 'drafts' ? { message: m } : m);
  const thread = threadId ? { threadId } : {};
  if (!/^Content-Type: multipart/m.test(mime.slice(0, mime.indexOf('\r\n\r\n'))))
    return ctx.api<T>(`${API}/${to}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: about({ raw: b64urlEncodeUtf8(mime), ...thread }),
    });
  const b = `sb${crypto.randomUUID()}`;
  return ctx.api<T>(`${UPLOAD}/${to}?uploadType=multipart`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${b}` },
    body: `--${b}\r\nContent-Type: application/json\r\n\r\n${about(thread)}\r\n--${b}\r\nContent-Type: message/rfc822\r\n\r\n${mime}\r\n--${b}--`,
  });
}

interface SendAs {
  sendAsEmail: string;
  displayName?: string;
  isDefault?: boolean;
  verificationStatus?: string;
}

/** The addresses this account may send as: its own, and each verified "Send mail as" alias. */
export async function sendAsList(ctx: CallCtx): Promise<SendAs[]> {
  const r = await ctx.api<{ sendAs?: SendAs[] }>(`${API}/settings/sendAs`);
  return (r.sendAs ?? []).filter((a) => (a.verificationStatus ?? 'accepted') === 'accepted');
}

const sender = (ctx: CallCtx, from?: SendAs) =>
  from?.sendAsEmail ?? ctx.account.display_name ?? ctx.account.label;

/** The send-as address an email goes from. Asked for: it must be one of the account's. A reply: the address the
 * original went to, or came from when it was ours. Otherwise, or if the aliases can't be read, Gmail's default. */
async function chooseFrom(ctx: CallCtx, asked?: string, orig?: Message): Promise<SendAs | undefined> {
  if (!asked && !orig) return undefined;
  let list: SendAs[];
  try {
    list = await sendAsList(ctx);
  } catch (e) {
    if (asked) throw e;
    return undefined;
  }
  const find = (email: string) => list.find((a) => a.sendAsEmail.toLowerCase() === email);
  if (asked) {
    const hit = addresses(asked).map(find).find(Boolean);
    if (!hit)
      throw new ToolError(
        'invalid_input',
        `${ctx.account.label} can't send as ${asked}. It can send as: ${list.map((a) => a.sendAsEmail).join(', ')}.`,
      );
    return hit;
  }
  const seen = ['From', 'To', 'Cc', 'Delivered-To'].flatMap((h) => addresses(header(orig, h)));
  return seen.map(find).find(Boolean);
}

/** Builds the MIME message, filling in the recipient, subject and threading headers for a reply. */
async function compose(ctx: CallCtx, input: Compose) {
  let to = input.to;
  let subject = input.subject;
  let threadId: string | undefined;
  let original: Message | undefined;
  const extra: string[] = [];
  if (input.reply_to_message_id) {
    const orig = await ctx.api<Message>(
      `${API}/messages/${encodeURIComponent(input.reply_to_message_id)}?format=metadata&metadataHeaders=From&metadataHeaders=Reply-To&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Delivered-To`,
    );
    original = orig;
    threadId = orig.threadId;
    to ||= header(orig, 'Reply-To') || header(orig, 'From');
    const s = header(orig, 'Subject');
    subject ||= /^re:/i.test(s) ? s : `Re: ${s}`;
    const msgId = header(orig, 'Message-ID');
    if (msgId)
      extra.push(
        `In-Reply-To: ${msgId}`,
        `References: ${[header(orig, 'References'), msgId].filter(Boolean).join(' ')}`,
      );
  }
  if (!to) throw new ToolError('invalid_input', 'to is required unless reply_to_message_id is set');
  const from = await chooseFrom(ctx, input.from, original);
  // Gmail fills in the default address itself, with the name it knows; an alias needs naming.
  if (from && !from.isDefault)
    extra.unshift(
      `From: ${from.displayName ? `${word(from.displayName)} <${from.sendAsEmail}>` : from.sendAsEmail}`,
    );
  const textPart = [
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64Lines(new TextEncoder().encode(input.body)),
  ].join('\r\n');
  const boundary = `mix${crypto.randomUUID()}`;
  return {
    to,
    subject,
    threadId,
    from,
    /** The finished message. Files are fetched only here, so a preview downloads none. */
    async mime() {
      const files = await loadFiles(ctx.env, input.files ?? [], MAX_ATTACHED);
      return [
        `To: ${to}`,
        ...(input.cc ? [`Cc: ${input.cc}`] : []),
        `Subject: ${word(subject ?? '')}`,
        ...extra,
        'MIME-Version: 1.0',
        ...(files.length
          ? [
              `Content-Type: multipart/mixed; boundary="${boundary}"`,
              '',
              ...[textPart, ...files.map(attachment)].flatMap((p) => [`--${boundary}`, p]),
              `--${boundary}--`,
            ]
          : [textPart]),
      ].join('\r\n');
    },
  };
}

async function createDraft(ctx: CallCtx, input: Compose) {
  const { to, subject, mime, threadId, from } = await compose(ctx, input);
  const draft = await submit<{ id: string; message: { id: string; threadId: string } }>(
    ctx,
    'drafts',
    await mime(),
    threadId,
  );
  return {
    draft_id: draft.id,
    message_id: draft.message.id,
    thread_id: draft.message.threadId,
    from: sender(ctx, from),
    to,
    subject,
    note: 'Saved to Drafts. Nothing was sent.',
  };
}
