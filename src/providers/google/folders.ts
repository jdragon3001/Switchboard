// Gmail folders (labels) and the rules that fill them. An email sent into a folder gets a rule for each person it
// went to, so their answers go to the folder instead of the inbox.
import { z } from 'zod';
import { type CallCtx, ToolError, tool } from '../kit.ts';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const RULES_SCOPE = 'https://www.googleapis.com/auth/gmail.settings.basic';

interface Label {
  id: string;
  name: string;
  type?: string;
}
interface Rule {
  id: string;
  criteria?: Record<string, unknown>;
  action?: { addLabelIds?: string[]; removeLabelIds?: string[]; forward?: string };
}

const post = <T>(ctx: CallCtx, path: string, body: object) =>
  ctx.api<T>(`${API}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
const labels = async (ctx: CallCtx) => (await ctx.api<{ labels?: Label[] }>(`${API}/labels`)).labels ?? [];
const rules = async (ctx: CallCtx) =>
  (await ctx.api<{ filter?: Rule[] }>(`${API}/settings/filters`)).filter ?? [];
const named = (all: Label[], name: string) =>
  all.find((l) => l.type !== 'system' && l.name.toLowerCase() === name.toLowerCase());

/** The plain addresses in "Dana <dana@x.com>, sam@y.com". */
export const addresses = (list: string) => [
  ...new Set((list.match(/[^\s<>,;:"'()]+@[^\s<>,;:"'()]+/g) ?? []).map((a) => a.toLowerCase())),
];

const own = (ctx: CallCtx) => ctx.account.display_name?.toLowerCase();

/** Whose answers a folder will collect, after checking that this account may make rules. */
export function answersFrom(ctx: CallCtx, recipients: string): string[] {
  ctx.needs([RULES_SCOPE]);
  return addresses(recipients).filter((a) => a !== own(ctx));
}

/** Finds or makes the folder, and a rule for each recipient who has none there. Runs before the email goes out, so
 * a refusal means nothing was sent. */
export async function prepareFolder(ctx: CallCtx, name: string, recipients: string): Promise<string> {
  const people = answersFrom(ctx, recipients);
  const [all, existing] = await Promise.all([labels(ctx), rules(ctx)]);
  const label = named(all, name) ?? (await post<Label>(ctx, 'labels', { name }));
  const covered = new Set(
    existing
      .filter((r) => r.action?.addLabelIds?.includes(label.id))
      .flatMap((r) => addresses(String(r.criteria?.from ?? ''))),
  );
  const missing = people.filter((a) => !covered.has(a));
  if (missing.length)
    await post(ctx, 'settings/filters', {
      criteria: { from: missing.join(' OR ') },
      action: { addLabelIds: [label.id], removeLabelIds: ['INBOX', 'SPAM'] },
    });
  return label.id;
}

/** Files a sent email. It has gone out already, so a failure here is told, never thrown: a retry would send twice. */
export async function fileSent(ctx: CallCtx, messageId: string, labelId: string): Promise<boolean> {
  try {
    await post(ctx, `messages/${encodeURIComponent(messageId)}/modify`, { addLabelIds: [labelId] });
    return true;
  } catch {
    return false;
  }
}

const folder = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe('Folder (label) name, e.g. "Data brokering". "Work/Brokers" puts it inside Work.');
const match = z.string().min(1).max(1000).optional();

const inWords = (c: Record<string, unknown>) =>
  Object.entries(c)
    .map(([k, v]) => (k === 'query' ? `matches: ${v}` : `${k}: ${v}`))
    .join(', ');

export const folderTools = [
  tool({
    name: 'gmail_create_rule',
    description:
      'Makes a Gmail rule (filter): mail that fits goes into a folder, which is made if needed. Works on new mail, and on up to 500 emails already there when include_existing is set.',
    kind: 'write',
    input: z.object({
      folder,
      from: match.describe('Sender: an address, a name, or a domain such as acme.com.'),
      to: match,
      subject: match.describe('Words in the subject.'),
      query: match.describe('Any other Gmail search, e.g. "has:attachment invoice".'),
      skip_inbox: z.boolean().default(true),
      mark_read: z.boolean().default(false),
      include_existing: z.boolean().default(false),
    }),
    async preview(ctx, i) {
      ctx.needs([RULES_SCOPE]);
      return {
        action: 'Make a Gmail rule',
        summary: `Mail with ${inWords(criteriaOf(i))} goes into "${i.folder}" in ${ctx.account.display_name}`,
        details: `When: ${inWords(criteriaOf(i))}\nFolder: ${i.folder}\nSkips the inbox: ${i.skip_inbox ? 'yes' : 'no'}\nMarked as read: ${i.mark_read ? 'yes' : 'no'}\nAlso mail already there: ${i.include_existing ? 'yes, up to 500' : 'no'}`,
      };
    },
    async run(ctx, i) {
      ctx.needs([RULES_SCOPE]);
      const criteria = criteriaOf(i);
      const label =
        named(await labels(ctx), i.folder) ?? (await post<Label>(ctx, 'labels', { name: i.folder }));
      const action = {
        addLabelIds: [label.id],
        removeLabelIds: [...(i.skip_inbox ? ['INBOX'] : []), ...(i.mark_read ? ['UNREAD'] : [])],
      };
      const rule = await post<Rule>(ctx, 'settings/filters', { criteria, action });
      let moved: number | undefined;
      if (i.include_existing) {
        const q = [
          i.from && `from:(${i.from})`,
          i.to && `to:(${i.to})`,
          i.subject && `subject:(${i.subject})`,
          i.query && `(${i.query})`,
        ]
          .filter(Boolean)
          .join(' ');
        const found = await ctx.api<{ messages?: { id: string }[] }>(
          `${API}/messages?${new URLSearchParams({ q, maxResults: '500' })}`,
        );
        const ids = (found.messages ?? []).map((m) => m.id);
        if (ids.length)
          await ctx.api(`${API}/messages/batchModify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids, ...action }),
            as: 'response',
          });
        moved = ids.length;
      }
      return { rule_id: rule.id, folder: label.name, existing_emails_filed: moved };
    },
  }),

  tool({
    name: 'gmail_list_rules',
    description:
      'Lists the Gmail rules (filters) of an account in plain words, with the id gmail_delete_rule takes.',
    kind: 'read',
    input: z.object({}),
    async run(ctx) {
      const [all, existing] = await Promise.all([labels(ctx), rules(ctx)]);
      const name = (id: string) => all.find((l) => l.id === id)?.name ?? id;
      return {
        rules: existing.map((r) => ({
          rule_id: r.id,
          when: inWords(r.criteria ?? {}),
          adds: r.action?.addLabelIds?.map(name),
          removes: r.action?.removeLabelIds?.map(name),
          forwards_to: r.action?.forward,
        })),
      };
    },
  }),

  tool({
    name: 'gmail_delete_rule',
    description: 'Deletes a Gmail rule. Mail it already filed stays where it is, and the folder stays too.',
    kind: 'write',
    input: z.object({ rule_id: z.string().min(1) }),
    async preview(ctx, { rule_id }) {
      ctx.needs([RULES_SCOPE]);
      const r = await ctx.api<Rule>(`${API}/settings/filters/${encodeURIComponent(rule_id)}`);
      return {
        action: 'Delete a Gmail rule',
        summary: `The rule for ${inWords(r.criteria ?? {})} in ${ctx.account.display_name}`,
        details: JSON.stringify({ criteria: r.criteria, action: r.action }, null, 2),
      };
    },
    async run(ctx, { rule_id }) {
      ctx.needs([RULES_SCOPE]);
      await ctx.api(`${API}/settings/filters/${encodeURIComponent(rule_id)}`, {
        method: 'DELETE',
        as: 'response',
      });
      return { rule_id, note: 'Deleted.' };
    },
  }),
];

function criteriaOf(i: { from?: string; to?: string; subject?: string; query?: string }) {
  const c = Object.fromEntries(
    (['from', 'to', 'subject', 'query'] as const).flatMap((k) => (i[k] ? [[k, i[k]]] : [])),
  );
  if (!Object.keys(c).length)
    throw new ToolError('invalid_input', 'Say which mail: give from, to, subject or query.');
  return c;
}
