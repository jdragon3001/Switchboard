import { z } from 'zod';
import { truncate, untrusted } from '../text.ts';
import { type CallCtx, type Provider, ToolError, tool } from './kit.ts';

const API = 'https://api.notion.com/v1';
const VERSION = '2026-03-11';
const MAX_BLOCK_REQUESTS = 30; // Workers allows 50 outgoing requests per call.

const notion = <T>(ctx: CallCtx, path: string, body?: unknown) =>
  ctx.api<T>(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'Notion-Version': VERSION,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

interface RichText {
  plain_text: string;
  href?: string | null;
}
const plain = (rt: RichText[] | undefined) =>
  (rt ?? []).map((t) => (t.href ? `[${t.plain_text}](${t.href})` : t.plain_text)).join('');

interface Obj {
  object: 'page' | 'data_source' | 'database';
  id: string;
  url?: string;
  title?: RichText[];
  last_edited_time?: string;
  properties?: Record<string, Prop>;
  parent?: Record<string, unknown>;
}

interface Prop {
  type: string;
  [k: string]: unknown;
}

function titleOf(o: Obj): string {
  if (o.title) return plain(o.title);
  const t = Object.values(o.properties ?? {}).find((p) => p.type === 'title');
  return t ? plain(t.title as RichText[]) : '';
}

/** Flattens a Notion property value into something short and readable. */
function propValue(p: Prop): unknown {
  const v = p[p.type] as unknown;
  switch (p.type) {
    case 'title':
    case 'rich_text':
      return plain(v as RichText[]);
    case 'select':
    case 'status':
      return (v as { name?: string } | null)?.name;
    case 'multi_select':
      return (v as { name: string }[]).map((s) => s.name);
    case 'people':
      return (v as { name?: string; id: string }[]).map((u) => u.name ?? u.id);
    case 'date':
      return v
        ? [(v as { start: string }).start, (v as { end?: string }).end].filter(Boolean).join(' → ')
        : null;
    case 'relation':
      return (v as { id: string }[]).map((r) => r.id);
    case 'formula':
      return (v as Prop) ? propValue(v as Prop) : null;
    case 'rollup': {
      const r = v as Prop;
      return r?.type === 'array' ? (r.array as Prop[]).map(propValue) : propValue(r);
    }
    case 'files':
      return (v as { name: string }[]).map((f) => f.name);
    case 'unique_id': {
      const u = v as { prefix?: string; number: number };
      return u.prefix ? `${u.prefix}-${u.number}` : u.number;
    }
    case 'created_by':
    case 'last_edited_by':
      return (v as { name?: string; id: string }).name ?? (v as { id: string }).id;
    default:
      return v;
  }
}

interface Block {
  id: string;
  type: string;
  has_children?: boolean;
  [k: string]: unknown;
}

function blockLine(b: Block, indent: string): string {
  const d = (b[b.type] ?? {}) as {
    rich_text?: RichText[];
    checked?: boolean;
    language?: string;
    title?: string;
    url?: string;
  };
  const t = plain(d.rich_text);
  switch (b.type) {
    case 'paragraph':
      return `${indent}${t}`;
    case 'heading_1':
      return `${indent}# ${t}`;
    case 'heading_2':
      return `${indent}## ${t}`;
    case 'heading_3':
      return `${indent}### ${t}`;
    case 'bulleted_list_item':
    case 'toggle':
      return `${indent}- ${t}`;
    case 'numbered_list_item':
      return `${indent}1. ${t}`;
    case 'to_do':
      return `${indent}- [${d.checked ? 'x' : ' '}] ${t}`;
    case 'quote':
    case 'callout':
      return `${indent}> ${t}`;
    case 'code':
      return `${indent}\`\`\`${d.language ?? ''}\n${t}\n${indent}\`\`\``;
    case 'divider':
      return `${indent}---`;
    case 'child_page':
      return `${indent}[Page: ${d.title ?? ''}] (id ${b.id})`;
    case 'child_database':
      return `${indent}[Database: ${d.title ?? ''}] (id ${b.id})`;
    case 'table_row':
      return `${indent}| ${((b.table_row as { cells: RichText[][] }).cells ?? []).map(plain).join(' | ')} |`;
    case 'bookmark':
    case 'embed':
    case 'link_preview':
      return `${indent}${d.url ?? ''}`;
    case 'image':
    case 'file':
    case 'pdf':
    case 'video':
      return `${indent}[${b.type}]`;
    default:
      return t ? `${indent}${t}` : '';
  }
}

async function pageMarkdown(ctx: CallCtx, pageId: string): Promise<{ text: string; complete: boolean }> {
  const lines: string[] = [];
  let requests = 0;
  let complete = true;
  const walk = async (id: string, depth: number) => {
    let cursor: string | undefined;
    do {
      if (requests >= MAX_BLOCK_REQUESTS) {
        complete = false;
        return;
      }
      requests++;
      const q = new URLSearchParams({ page_size: '100' });
      if (cursor) q.set('start_cursor', cursor);
      const r = await notion<{ results: Block[]; next_cursor: string | null }>(
        ctx,
        `/blocks/${id}/children?${q}`,
      );
      for (const b of r.results) {
        const line = blockLine(b, '  '.repeat(depth));
        if (line) lines.push(line);
        if (b.has_children && depth < 3 && b.type !== 'child_page' && b.type !== 'child_database')
          await walk(b.id, depth + 1);
      }
      cursor = r.next_cursor ?? undefined;
    } while (cursor);
  };
  await walk(pageId, 0);
  return { text: lines.join('\n'), complete };
}

const brief = (o: Obj) => ({
  id: o.id,
  kind: o.object === 'page' ? 'page' : 'database',
  title: titleOf(o),
  url: o.url,
  edited: o.last_edited_time,
});

export const notionProvider: Provider = {
  id: 'notion',
  displayName: 'Notion',
  auth: {
    kind: 'api_key',
    helpUrl: 'https://www.notion.so/profile/integrations',
    keyPattern: /^(ntn_|secret_)[A-Za-z0-9]{20,}$/,
  },
  async whoami(ctx) {
    const me = await notion<{
      id: string;
      name?: string;
      bot?: { workspace_name?: string; workspace_id?: string };
    }>(ctx, '/users/me');
    return {
      externalId: me.bot?.workspace_id ?? me.id,
      displayName: me.bot?.workspace_name ?? me.name ?? 'Notion workspace',
    };
  },
  tools: [
    tool({
      name: 'notion_search',
      description:
        'Searches the Notion pages and databases shared with the Switchboard integration, by title.',
      kind: 'read',
      allAccounts: true,
      input: z.object({
        query: z.string().default(''),
        type: z.enum(['page', 'database']).optional(),
        max_results: z.number().int().min(1).max(50).default(20),
        cursor: z.string().optional(),
      }),
      async run(ctx, i) {
        const r = await notion<{ results: Obj[]; next_cursor: string | null }>(ctx, '/search', {
          query: i.query,
          page_size: i.max_results,
          ...(i.cursor ? { start_cursor: i.cursor } : {}),
          ...(i.type
            ? { filter: { property: 'object', value: i.type === 'page' ? 'page' : 'data_source' } }
            : {}),
          sort: { direction: 'descending', timestamp: 'last_edited_time' },
        });
        return { results: r.results.map(brief), next_cursor: r.next_cursor ?? undefined };
      },
    }),

    tool({
      name: 'notion_read_page',
      description:
        'Reads a Notion page as Markdown: its properties and its content, including nested blocks.',
      kind: 'read',
      input: z.object({
        page_id: z.string().min(1).describe('Page id or URL.'),
        max_chars: z.number().int().min(500).max(200_000).default(20_000),
      }),
      async run(ctx, i) {
        const id = notionId(i.page_id);
        const page = await notion<Obj>(ctx, `/pages/${id}`);
        const { text, complete } = await pageMarkdown(ctx, id);
        const properties = Object.fromEntries(
          Object.entries(page.properties ?? {})
            .filter(([, p]) => p.type !== 'title')
            .map(([k, p]) => [k, propValue(p)]),
        );
        return {
          id: page.id,
          title: titleOf(page),
          url: page.url,
          properties,
          content: untrusted(truncate(text, i.max_chars)),
          ...(complete ? {} : { note: 'The page is very long; only the first part was read.' }),
        };
      },
    }),

    tool({
      name: 'notion_query_database',
      description:
        'Lists the rows of a Notion database, with each property flattened. `filter` and `sorts` take Notion’s own query JSON, e.g. {"property":"Status","status":{"equals":"Done"}}.',
      kind: 'read',
      input: z.object({
        database_id: z.string().min(1).describe('Database id or URL (a data source id also works).'),
        filter: z.record(z.string(), z.unknown()).optional(),
        sorts: z.array(z.record(z.string(), z.unknown())).optional(),
        max_results: z.number().int().min(1).max(100).default(25),
        cursor: z.string().optional(),
      }),
      async run(ctx, i) {
        const id = notionId(i.database_id);
        // Since API version 2025-09-03, rows belong to a data source inside the database.
        let source = id;
        try {
          const db = await notion<{ data_sources?: { id: string }[] }>(ctx, `/databases/${id}`);
          source = db.data_sources?.[0]?.id ?? id;
        } catch (e) {
          if (!(e instanceof ToolError && e.code === 'invalid_input')) throw e;
        }
        const r = await notion<{ results: Obj[]; next_cursor: string | null }>(
          ctx,
          `/data_sources/${source}/query`,
          {
            page_size: i.max_results,
            ...(i.filter ? { filter: i.filter } : {}),
            ...(i.sorts ? { sorts: i.sorts } : {}),
            ...(i.cursor ? { start_cursor: i.cursor } : {}),
          },
        );
        return {
          rows: r.results.map((row) => ({
            id: row.id,
            url: row.url,
            ...Object.fromEntries(Object.entries(row.properties ?? {}).map(([k, p]) => [k, propValue(p)])),
          })),
          next_cursor: r.next_cursor ?? undefined,
        };
      },
    }),
  ],
};

/** Accepts a bare id, a dashed UUID or a notion.so URL. */
export function notionId(input: string): string {
  const m = /([0-9a-f]{32})(?:[?#]|$)/i.exec(input.replace(/-/g, ''));
  if (!m?.[1]) throw new ToolError('invalid_input', `Not a Notion id or URL: ${input}`);
  const h = m[1].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
