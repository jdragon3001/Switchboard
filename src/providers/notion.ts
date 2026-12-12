import { z } from 'zod';
import { fileLines, findFile, loadFiles, opened } from '../files.ts';
import { truncate, untrusted } from '../text.ts';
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

const API = 'https://api.notion.com/v1';
const VERSION = '2026-03-11';
const MAX_BLOCK_REQUESTS = 30; // Workers allows 50 outgoing requests per call.

const notion = <T>(
  ctx: CallCtx,
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
) =>
  ctx.api<T>(`${API}${path}`, {
    method,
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

/** Flattens a Notion property value into something short and readable. `ref` gives the id of its nth file. */
function propValue(p: Prop, ref?: (n: number) => string): unknown {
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
      return r?.type === 'array' ? (r.array as Prop[]).map((x) => propValue(x)) : propValue(r);
    }
    case 'files':
      return (v as { name: string }[]).map((f, n) => (ref ? { name: f.name, file: ref(n) } : f.name));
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

/** Where Notion keeps a file: its own link, which lasts an hour, or someone else's. */
interface Hosted {
  name?: string;
  caption?: RichText[];
  file?: { url: string };
  external?: { url: string };
}

/** A block's file by the block's id, or one in a property by "<page id>/<property>/<position>". */
async function openNotionFile(ctx: CallCtx, id: string): Promise<StoredFile> {
  const [at = '', property, n] = id.split('/');
  let f: Hosted | undefined;
  if (property) {
    const page = await notion<Obj>(ctx, `/pages/${notionId(at)}`);
    f = (page.properties?.[decodeURIComponent(property)]?.files as Hosted[] | undefined)?.[Number(n)];
  } else {
    const b = await notion<Block>(ctx, `/blocks/${notionId(at)}`);
    f = b[b.type] as Hosted | undefined;
  }
  if (f?.external) return (await findFile(ctx.env, f.external.url)).file;
  if (!f?.file) throw new ToolError('invalid_input', 'There is no file there any more.');
  // The link carries its own permission, and the token stays with Notion.
  const res = await ctx.api<Response>(f.file.url, { as: 'response', auth: () => ({}), reauthOn401: false });
  return { ...opened(res, f.file.url, f.name), link: undefined };
}

const FILE_BLOCKS = new Set(['image', 'file', 'pdf', 'video', 'audio']);

function blockLine(b: Block, indent: string, ref?: string): string {
  if (FILE_BLOCKS.has(b.type)) {
    const f = (b[b.type] ?? {}) as Hosted;
    const name = f.name || plain(f.caption);
    return `${indent}[${b.type}${name ? `: ${name}` : ''}]${ref ? ` (file: ${ref})` : ''}`;
  }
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
        const line = blockLine(b, '  '.repeat(depth), fileRef(ctx, b.id));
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

// ---------- writing ----------

type Schema = Record<string, { type: string }>;

const DATA_TYPES = new Set([
  'title',
  'rich_text',
  'number',
  'select',
  'status',
  'multi_select',
  'date',
  'checkbox',
  'url',
  'email',
  'phone_number',
  'people',
  'relation',
]);

// Notion allows 2000 characters in one piece of text.
const richText = (v: unknown) =>
  (String(v).match(/[\s\S]{1,2000}/g) ?? []).map((content) => ({ text: { content } }));
const list = (v: unknown) => (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim());

/** Turns a plain value into Notion's form for that kind of property. Null empties it. */
function toProp(name: string, type: string, v: unknown): unknown {
  if (!DATA_TYPES.has(type))
    throw new ToolError('invalid_input', `"${name}" is a ${type} property, which cannot be set here.`);
  const bad = (want: string) => new ToolError('invalid_input', `"${name}" needs ${want}.`);
  const empty = v === null || v === '';
  switch (type) {
    case 'title':
    case 'rich_text':
      return { [type]: empty ? [] : richText(v) };
    case 'number': {
      const n = Number(v);
      if (!empty && !Number.isFinite(n)) throw bad('a number');
      return { number: empty ? null : n };
    }
    case 'checkbox':
      if (typeof v !== 'boolean') throw bad('true or false');
      return { checkbox: v };
    case 'select':
    case 'status':
      return { [type]: empty ? null : { name: String(v) } };
    case 'multi_select':
      return { multi_select: empty ? [] : list(v).map((x) => ({ name: x })) };
    case 'people':
    case 'relation':
      return { [type]: empty ? [] : list(v).map((x) => ({ id: notionId(x) })) };
    case 'date': {
      if (empty) return { date: null };
      if (typeof v === 'object') return { date: v };
      const [start, end] = String(v).split(/\s*→\s*/);
      return { date: { start, ...(end ? { end } : {}) } };
    }
    default:
      return { [type]: empty ? null : String(v) };
  }
}

function toProps(schema: Schema, values: Record<string, unknown>, title?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    const name = Object.keys(schema).find((n) => n.toLowerCase() === k.toLowerCase());
    if (!name)
      throw new ToolError(
        'invalid_input',
        `There is no property "${k}". This one has: ${Object.keys(schema).join(', ')}.`,
      );
    out[name] = toProp(name, (schema[name] as { type: string }).type, v);
  }
  if (title !== undefined) {
    const name = Object.keys(schema).find((n) => schema[n]?.type === 'title') ?? 'title';
    out[name] = { title: richText(title) };
  }
  return out;
}

/** Since API version 2025-09-03, rows belong to a data source inside the database. */
async function dataSource(ctx: CallCtx, id: string): Promise<string> {
  try {
    const db = await notion<{ data_sources?: { id: string }[] }>(ctx, `/databases/${id}`);
    return db.data_sources?.[0]?.id ?? id;
  } catch (e) {
    if (!(e instanceof ToolError && e.code === 'invalid_input')) throw e;
    return id;
  }
}

type NewPage = { parent_id: string; parent: 'page' | 'database'; properties: Record<string, unknown> } & {
  title: string;
  content?: string;
};

/** Finds the parent and builds the request, so a wrong id or property name fails before the owner is asked. */
async function newPage(ctx: CallCtx, i: NewPage) {
  const id = notionId(i.parent_id);
  let parentTitle: string;
  let parent: object;
  let schema: Schema;
  if (i.parent === 'page') {
    if (Object.keys(i.properties).length)
      throw new ToolError('invalid_input', 'properties only exist on rows of a database');
    parentTitle = titleOf(await notion<Obj>(ctx, `/pages/${id}`));
    parent = { page_id: id };
    schema = { title: { type: 'title' } };
  } else {
    const source = await dataSource(ctx, id);
    const ds = await notion<Obj>(ctx, `/data_sources/${source}`);
    parentTitle = titleOf(ds);
    parent = { type: 'data_source_id', data_source_id: source };
    schema = (ds.properties ?? {}) as Schema;
  }
  return {
    where: `the ${i.parent} "${parentTitle || id}"`,
    body: {
      parent,
      properties: toProps(schema, i.properties, i.title),
      ...(i.content ? { markdown: i.content, markdown_version: 'v2' } : {}),
    },
  };
}

type PageUpdate = {
  page_id: string;
  title?: string;
  properties: Record<string, unknown>;
  in_trash?: boolean;
};

async function pageUpdate(ctx: CallCtx, i: PageUpdate) {
  const id = notionId(i.page_id);
  const page = await notion<Obj>(ctx, `/pages/${id}`);
  const properties = toProps((page.properties ?? {}) as Schema, i.properties, i.title);
  if (!Object.keys(properties).length && i.in_trash === undefined)
    throw new ToolError('invalid_input', 'give a title, properties or in_trash');
  return {
    id,
    page,
    body: {
      ...(Object.keys(properties).length ? { properties } : {}),
      ...(i.in_trash === undefined ? {} : { in_trash: i.in_trash }),
    },
  };
}

const markdown = z
  .string()
  .min(1)
  .max(100_000)
  .describe('Markdown, with a blank line between blocks. To-dos are "- [ ] text".');

type ContentEdit = { page_id: string; add?: string; at: 'start' | 'end' } & {
  replace?: { old: string; new: string; all: boolean }[];
  replace_everything?: string;
};

function contentCommand(i: ContentEdit): object {
  const given = [i.add, i.replace, i.replace_everything].filter((x) => x !== undefined).length;
  if (given !== 1)
    throw new ToolError('invalid_input', 'give exactly one of add, replace, replace_everything');
  if (i.add !== undefined)
    return { type: 'insert_content', insert_content: { content: i.add, position: { type: i.at } } };
  if (i.replace)
    return {
      type: 'update_content',
      update_content: {
        content_updates: i.replace.map((r) => ({
          old_str: r.old,
          new_str: r.new,
          ...(r.all ? { replace_all_matches: true } : {}),
        })),
      },
    };
  return { type: 'replace_content', replace_content: { new_str: i.replace_everything } };
}

/** A path under the Notion API, and nothing else on that host. */
function apiPath(path: string): string {
  const u = URL.parse(`${API}${path}`);
  if (!u?.href.startsWith(`${API}/`) || u.pathname.startsWith('/v1/oauth'))
    throw new ToolError('invalid_input', 'path must be a Notion API path such as /blocks/<id>');
  return `${u.pathname.slice('/v1'.length)}${u.search}`;
}
const pathArg = z
  .string()
  .regex(/^\/[a-z]/, 'must start with /')
  .describe('Path after /v1, e.g. "/comments?block_id=<page id>".');

/** The words of the page, block or comment a path is about, so the owner sees more than an id. */
async function aboutPath(ctx: CallCtx, path: string): Promise<string> {
  const [, kind, id] = /^\/(pages|blocks|comments|databases|data_sources)\/([^/?]+)/.exec(path) ?? [];
  if (!kind) return '';
  const o = await notion<Obj & Block & { rich_text?: RichText[] }>(ctx, `/${kind}/${id}`);
  const words = kind === 'blocks' ? blockLine(o, '') || o.type : plain(o.rich_text) || titleOf(o);
  return `${kind.replace('_', ' ').replace(/s$/, '')} "${words.slice(0, 200)}"`;
}

interface Comment {
  discussion_id: string;
  rich_text: RichText[];
}

/** The discussion a reply goes to, checked to be on the page or block given. */
async function discussion(ctx: CallCtx, on: string, id: string): Promise<Comment[]> {
  let cursor: string | undefined;
  const found: Comment[] = [];
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ block_id: on, page_size: '100' });
    if (cursor) q.set('start_cursor', cursor);
    const r = await notion<{ results: Comment[]; next_cursor?: string | null }>(ctx, `/comments?${q}`);
    found.push(...r.results.filter((c) => c.discussion_id === id));
    cursor = r.next_cursor ?? undefined;
    if (!cursor) break;
  }
  if (!found.length)
    throw new ToolError(
      'invalid_input',
      'That discussion is not on this page. For a comment on one block, pass the id of the block as page_id.',
    );
  return found;
}

const actingAs = (ctx: CallCtx) => ctx.account.display_name ?? ctx.account.label;

const propFile = (ctx: CallCtx, page: string, property: string) => (n: number) =>
  fileRef(ctx, `${page}/${encodeURIComponent(property)}/${n}`);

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
  about:
    'notion_search first, then read, create, edit or comment by page id. For anything else: notion_read or notion_write.',
  auth: {
    kind: 'api_key',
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
  file: openNotionFile,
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
        'Reads a Notion page as Markdown: its properties and its content, including nested blocks. Pictures and files are listed with a `file` id: view_file shows them.',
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

            .map(([k, p]) => [k, propValue(p, propFile(ctx, page.id, k))]),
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
        const source = await dataSource(ctx, notionId(i.database_id));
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
            ...Object.fromEntries(
              Object.entries(row.properties ?? {}).map(([k, p]) => [
                k,
                propValue(p, propFile(ctx, row.id, k)),
              ]),
            ),
          })),
          next_cursor: r.next_cursor ?? undefined,
        };
      },
    }),

    tool({
      name: 'notion_create_page',
      description:
        'Creates a Notion page inside another page, or a row in a database. For a row, set properties by name with plain values, e.g. {"Status":"Todo","Due":"2026-01-15","Tags":["a","b"]}.',
      kind: 'write',
      input: z.object({
        parent: z.enum(['page', 'database']).describe('What parent_id is.'),
        parent_id: z.string().min(1).describe('Id or URL of the page or database to create it in.'),
        title: z.string().min(1),
        properties: z.record(z.string(), z.unknown()).default({}),
        content: markdown.optional(),
      }),
      async preview(ctx, i) {
        const { where } = await newPage(ctx, i);
        const props = Object.entries(i.properties).map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
        return {
          action: i.parent === 'page' ? 'Create a Notion page' : 'Add a row to a Notion database',
          summary: `"${i.title}" in ${where}, as ${actingAs(ctx)}`,
          details: [`In: ${where}`, `Title: ${i.title}`, ...props, '', i.content ?? ''].join('\n'),
        };
      },
      async run(ctx, i) {
        const page = await notion<Obj>(ctx, '/pages', (await newPage(ctx, i)).body);
        return { page_id: page.id, url: page.url, note: 'Created. notion_update_page in_trash removes it.' };
      },
    }),

    tool({
      name: 'notion_update_page',
      description:
        "Changes a Notion page's title or properties (plain values by name; null empties one), or moves it to the trash and back with in_trash. Use notion_edit_content for the text on the page.",
      kind: 'write',
      input: z.object({
        page_id: z.string().min(1).describe('Page id or URL.'),
        title: z.string().min(1).optional(),
        properties: z.record(z.string(), z.unknown()).default({}),
        in_trash: z.boolean().optional().describe('true moves it to the trash, false restores it.'),
      }),
      async preview(ctx, i) {
        const { page } = await pageUpdate(ctx, i);
        const was = page.properties ?? {};
        const changes = Object.entries(i.properties).map(([k, v]) => {
          const name = Object.keys(was).find((n) => n.toLowerCase() === k.toLowerCase()) as string;
          return `${name}: ${JSON.stringify(propValue(was[name] as Prop) ?? null)} → ${JSON.stringify(v)}`;
        });
        const action =
          i.in_trash === true
            ? 'Move a Notion page to the trash'
            : i.in_trash === false
              ? 'Restore a Notion page from the trash'
              : 'Change a Notion page';
        return {
          action,
          summary: `"${titleOf(page) || page.id}", as ${actingAs(ctx)}`,
          details: [
            `Page: ${titleOf(page)}`,
            page.url ?? '',
            ...(i.title ? [`Title → ${i.title}`] : []),
            ...changes,
          ].join('\n'),
        };
      },
      async run(ctx, i) {
        const { id, body } = await pageUpdate(ctx, i);
        const page = await notion<Obj>(ctx, `/pages/${id}`, body, 'PATCH');
        return { page_id: page.id, url: page.url, note: 'Changed.' };
      },
    }),

    tool({
      name: 'notion_edit_content',
      description:
        'Edits the text on a Notion page. Give one of: add (at the start or end), replace (find and replace; each old text must appear exactly once unless all is true), or replace_everything.',
      kind: 'write',
      input: z.object({
        page_id: z.string().min(1).describe('Page id or URL.'),
        add: markdown.optional(),
        at: z.enum(['start', 'end']).default('end').describe('Where add goes.'),
        replace: z
          .array(z.object({ old: z.string().min(1), new: z.string(), all: z.boolean().default(false) }))
          .min(1)
          .max(50)
          .optional(),
        replace_everything: markdown.optional(),
      }),
      async preview(ctx, i) {
        contentCommand(i);
        const page = await notion<Obj>(ctx, `/pages/${notionId(i.page_id)}`);
        const what = i.add
          ? `Add at the ${i.at}:\n${i.add}`
          : i.replace
            ? i.replace
                .map((r) => `Find${r.all ? ' everywhere' : ''}: ${r.old}\nReplace with: ${r.new}`)
                .join('\n\n')
            : `Replace the whole page with:\n${i.replace_everything}`;
        return {
          action: i.replace_everything ? 'Replace everything on a Notion page' : 'Edit a Notion page',
          summary: `"${titleOf(page) || page.id}", as ${actingAs(ctx)}`,
          details: `Page: ${titleOf(page)}\n${page.url ?? ''}\n\n${what}`,
        };
      },
      async run(ctx, i) {
        const id = notionId(i.page_id);
        const r = await notion<{ warnings?: unknown[] }>(
          ctx,
          `/pages/${id}/markdown`,
          { markdown_version: 'v2', ...contentCommand(i) },
          'PATCH',
        );
        return {
          page_id: id,
          note: r.warnings?.length ? 'Edited, but some of it was skipped: see warnings.' : 'Edited.',
          warnings: r.warnings?.length ? untrusted(JSON.stringify(r.warnings)) : undefined,
        };
      },
    }),

    tool({
      name: 'notion_add_files',
      description: 'Adds pictures, PDFs, videos or other files at the end of a Notion page.',
      kind: 'write',
      input: z.object({ page_id: z.string().min(1).describe('Page id or URL.'), files: filesArg }),
      async preview(ctx, i) {
        const page = await notion<Obj>(ctx, `/pages/${notionId(i.page_id)}`);
        return {
          action: 'Add files to a Notion page',
          summary: `${i.files.map((f) => f.name).join(', ')} on "${titleOf(page) || page.id}", as ${actingAs(ctx)}`,
          details: `Page: ${titleOf(page)}\n${page.url ?? ''}\n${await fileLines(ctx.env, i.files)}`,
        };
      },
      async run(ctx, i) {
        const children: object[] = [];
        for (const f of await loadFiles(ctx.env, i.files)) {
          const up = await notion<{ id: string }>(ctx, '/file_uploads', {
            filename: f.name,
            content_type: f.type,
          });
          const body = new FormData();
          body.set('file', new Blob([f.bytes], { type: f.type }), f.name);
          await ctx.api(`${API}/file_uploads/${up.id}/send`, {
            method: 'POST',
            headers: { 'Notion-Version': VERSION },
            body,
          });
          const media = f.type.split('/')[0] as string;
          const type =
            f.type === 'application/pdf'
              ? 'pdf'
              : ['image', 'video', 'audio'].includes(media)
                ? media
                : 'file';
          children.push({ type, [type]: { type: 'file_upload', file_upload: { id: up.id } } });
        }
        const id = notionId(i.page_id);
        const r = await notion<{ results: Block[] }>(ctx, `/blocks/${id}/children`, { children }, 'PATCH');
        return {
          page_id: id,
          files: r.results.map((b, n) => ({ name: i.files[n]?.name, file: fileRef(ctx, b.id) })),
          note: 'Added. notion_write DELETE /blocks/<id> removes one; its id is the last part of `file`.',
        };
      },
    }),

    tool({
      name: 'notion_comment',
      description:
        'Comments on a Notion page, or replies in a discussion when discussion_id is set (notion_read "/comments?block_id=<page id>" lists them).',
      kind: 'write',
      input: z.object({
        page_id: z
          .string()
          .min(1)
          .describe('Page id or URL. For a reply to a comment on one block, the id of that block.'),
        text: z.string().min(1).max(10_000).describe('Markdown.'),
        discussion_id: z.string().optional(),
      }),
      async preview(ctx, i) {
        if (i.discussion_id) {
          const thread = await discussion(ctx, notionId(i.page_id), i.discussion_id);
          return {
            action: 'Reply to a Notion comment',
            summary: `As ${actingAs(ctx)}`,
            details: `In the discussion:\n${thread.map((c) => `> ${plain(c.rich_text)}`).join('\n')}\n\nReply:\n${i.text}`,
          };
        }
        const page = await notion<Obj>(ctx, `/pages/${notionId(i.page_id)}`);
        return {
          action: 'Comment on a Notion page',
          summary: `On "${titleOf(page) || page.id}", as ${actingAs(ctx)}`,
          details: `Page: ${titleOf(page)}\n${page.url ?? ''}\n\n${i.text}`,
        };
      },
      async run(ctx, i) {
        const r = await notion<{ id: string; discussion_id?: string }>(ctx, '/comments', {
          ...(i.discussion_id
            ? { discussion_id: i.discussion_id }
            : { parent: { page_id: notionId(i.page_id) } }),
          markdown: i.text,
          markdown_version: 'v2',
        });
        return { comment_id: r.id, discussion_id: r.discussion_id, note: 'Comment added.' };
      },
    }),

    tool({
      name: 'notion_read',
      description:
        'Calls any read-only (GET) Notion API path, e.g. "/comments?block_id=…", "/users", "/blocks/<id>/children", "/data_sources/<id>" (a database’s properties).',
      kind: 'read',
      input: z.object({
        path: pathArg,
        max_chars: z.number().int().min(500).max(200_000).default(30_000),
      }),
      async run(ctx, i) {
        const r = await notion<unknown>(ctx, apiPath(i.path));
        return { response: untrusted(truncate(JSON.stringify(r), i.max_chars)) };
      },
    }),

    tool({
      name: 'notion_write',
      description:
        'Calls any Notion API path that changes something, for what the other tools do not cover: create a database (POST /databases), change its properties (PATCH /data_sources/<id>), move a page (POST /pages/<id>/move), edit or delete one block (PATCH or DELETE /blocks/<id>), delete a comment (DELETE /comments/<id>).',
      kind: 'write',
      input: z.object({
        method: z.enum(['POST', 'PATCH', 'PUT', 'DELETE']),
        path: pathArg,
        body: z.record(z.string(), z.unknown()).optional().describe('The JSON request body.'),
      }),
      async preview(ctx, i) {
        const path = apiPath(i.path);
        const about = await aboutPath(ctx, path);
        return {
          action: `${i.method === 'DELETE' ? 'Delete' : 'Change'} in Notion: ${i.method} ${path}`.slice(
            0,
            200,
          ),
          summary: `As ${actingAs(ctx)}${about ? `, on ${about}` : ''}`,
          details: `Notion: ${i.method} ${path}\n${about}\n${i.body ? inFull(i.body) : ''}`,
        };
      },
      async run(ctx, i) {
        const r = await notion<unknown>(ctx, apiPath(i.path), i.body, i.method);
        return { response: untrusted(truncate(JSON.stringify(r), 10_000)) };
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
