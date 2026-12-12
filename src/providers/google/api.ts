// The whole Google API for Gmail, Drive, Calendar, Docs, Sheets, Slides, Forms, Meet and Contacts, through Google's own Discovery
// documents: google_discover shows what exists, google_read calls any GET method, google_write any other.
import { z } from 'zod';
import { b64Utf8, truncate, untrusted } from '../../text.ts';
import { type CallCtx, ImageResult, inFull, ToolError, tool } from '../kit.ts';

const SERVICES = {
  gmail: 'v1',
  drive: 'v3',
  calendar: 'v3',
  docs: 'v1',
  sheets: 'v4',
  slides: 'v1',
  forms: 'v1',
  meet: 'v2',
  people: 'v1',
} as const;
type Service = keyof typeof SERVICES;
const service = z
  .enum(Object.keys(SERVICES) as [Service, ...Service[]])
  .describe('meet holds call records and transcripts; people holds contacts.');

interface Param {
  type?: string;
  location?: 'path' | 'query';
  required?: boolean;
  description?: string;
  enum?: string[];
  repeated?: boolean;
}
interface Method {
  id: string;
  path: string;
  flatPath?: string;
  httpMethod: string;
  description?: string;
  parameters?: Record<string, Param>;
  request?: { $ref: string };
  response?: { $ref: string };
  scopes?: string[];
  supportsMediaUpload?: boolean;
  mediaUpload?: { protocols?: { simple?: { path: string } } };
}
interface Resource {
  methods?: Record<string, Method>;
  resources?: Record<string, Resource>;
}
interface Schema {
  type?: string;
  description?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  $ref?: string;
  enum?: string[];
}
interface Discovery extends Resource {
  rootUrl: string;
  servicePath: string;
  schemas?: Record<string, Schema>;
}

const docs = new Map<Service, Promise<Discovery>>();

/** Google's central list leaves out its newer APIs, which publish their own. */
const discoveryUrl = (s: Service) =>
  s === 'forms' || s === 'meet'
    ? `https://${s}.googleapis.com/$discovery/rest?version=${SERVICES[s]}`
    : `https://www.googleapis.com/discovery/v1/apis/${s}/${SERVICES[s]}/rest`;

function discovery(ctx: CallCtx, s: Service): Promise<Discovery> {
  let d = docs.get(s);
  if (!d) {
    // Public, so it goes without the account's token.
    d = ctx.api<Discovery>(discoveryUrl(s), {
      auth: () => ({}),
      reauthOn401: false,
    });
    d.catch(() => docs.delete(s));
    docs.set(s, d);
  }
  return d;
}

/** Finds "users.messages.send" in a Discovery document. */
function findMethod(d: Discovery, s: Service, name: string): Method {
  const parts = name.replace(new RegExp(`^${s}\\.`), '').split('.');
  let node: Resource = d;
  for (const part of parts.slice(0, -1)) {
    const next = node.resources?.[part];
    if (!next)
      throw new ToolError(
        'invalid_input',
        `${s} has no "${parts.slice(0, -1).join('.')}". Call google_discover.`,
      );
    node = next;
  }
  const m = node.methods?.[parts.at(-1) ?? ''];
  if (!m) throw new ToolError('invalid_input', `${s} has no method "${name}". Call google_discover.`);
  return m;
}

const firstSentence = (t = '') => t.split(/(?<=\.)\s/)[0]?.slice(0, 160) ?? '';

function listMethods(node: Resource, prefix: string, out: string[]) {
  for (const [n, m] of Object.entries(node.methods ?? {}))
    out.push(`${prefix}${n} [${m.httpMethod}] ${firstSentence(m.description)}`);
  for (const [n, r] of Object.entries(node.resources ?? {})) listMethods(r, `${prefix}${n}.`, out);
}

/** A schema's fields, one level deep, so Claude can write a request body. */
function describeSchema(d: Discovery, ref: string | undefined, depth = 0): unknown {
  const s = ref ? d.schemas?.[ref] : undefined;
  if (!s?.properties) return ref;
  return Object.fromEntries(
    Object.entries(s.properties).map(([k, v]) => {
      const inner = v.$ref ?? v.items?.$ref;
      const type = v.$ref ? v.$ref : v.type === 'array' ? `${v.items?.$ref ?? v.items?.type}[]` : v.type;
      return [
        k,
        depth < 1 && inner && d.schemas?.[inner]?.properties
          ? { type, fields: describeSchema(d, inner, depth + 1) }
          : `${type}${v.enum ? ` (${v.enum.join('|')})` : ''} ${firstSentence(v.description)}`.trim(),
      ];
    }),
  );
}

/** Fills in the path, puts the rest in the query string. Gmail's userId defaults to "me". */
function buildUrl(d: Discovery, s: Service, m: Method, params: Record<string, unknown>, upload: boolean) {
  const p = { ...params };
  if (s === 'gmail' && m.parameters?.userId && p.userId === undefined) p.userId = 'me';
  for (const [k, def] of Object.entries(m.parameters ?? {}))
    if (def.required && def.location === 'path' && p[k] === undefined)
      throw new ToolError('invalid_input', `params.${k} is required`);
  const template = upload ? (m.mediaUpload?.protocols?.simple?.path ?? '') : m.path;
  const path = template.replace(/\{(\+?)([^}]+)\}/g, (_x, plus: string, name: string) => {
    const v = String(p[name] ?? '');
    delete p[name];
    return plus ? encodeURI(v) : encodeURIComponent(v);
  });
  const base = upload ? `${d.rootUrl.replace(/\/$/, '')}${path}` : `${d.rootUrl}${d.servicePath}${path}`;
  const url = new URL(base);
  for (const [k, v] of Object.entries(p)) {
    if (v === undefined || v === null) continue;
    for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(one));
  }
  if (upload) url.searchParams.set('uploadType', 'multipart');
  return url;
}

const params = z.record(z.string(), z.unknown()).default({}).describe('Path and query parameters by name.');
const method = z.string().min(3).describe('Method name from google_discover, e.g. "users.messages.list".');

async function call(
  ctx: CallCtx,
  i: { service: Service; method: string; params: Record<string, unknown>; body?: unknown; max_chars: number },
  upload?: { mime_type: string; base64?: string; text?: string },
) {
  const d = await discovery(ctx, i.service);
  const m = findMethod(d, i.service, i.method);
  if (upload && !m.supportsMediaUpload)
    throw new ToolError('invalid_input', `${i.method} does not take a file upload`);
  ctx.needs(m.scopes ?? []);
  const url = buildUrl(d, i.service, m, i.params, !!upload);
  const init: RequestInit = { method: m.httpMethod };
  if (upload) {
    const boundary = `sb${crypto.randomUUID().replace(/-/g, '')}`;
    const data = upload.base64 ?? b64Utf8(upload.text ?? '');
    init.headers = { 'Content-Type': `multipart/related; boundary=${boundary}` };
    init.body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(i.body ?? {}),
      `--${boundary}`,
      `Content-Type: ${upload.mime_type}`,
      'Content-Transfer-Encoding: base64',
      '',
      data,
      `--${boundary}--`,
    ].join('\r\n');
  } else if (i.body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(i.body);
  }
  const res = await ctx.api<Response>(url.toString(), { ...init, as: 'response' });
  const type = res.headers.get('Content-Type') ?? '';
  if (type.startsWith('image/')) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > 4_000_000)
      throw new ToolError(
        'not_supported',
        'The picture is over 4 MB. Use drive_view_image for a smaller copy.',
      );
    return new ImageResult(bytes, type.split(';')[0] as string, { method: m.id });
  }
  const textBody = res.status === 204 ? '' : await res.text();
  // Responses hold other people's words (mail, files, events), so all of it is marked untrusted.
  return {
    method: m.id,
    http_status: res.status,
    response: untrusted(truncate(textBody || '(empty)', i.max_chars)),
  };
}

const describeCall = (i: {
  service: string;
  method: string;
  params: Record<string, unknown>;
  body?: unknown;
}) =>
  [
    `Google ${i.service}: ${i.method}`,
    Object.keys(i.params).length ? `Parameters: ${JSON.stringify(i.params)}` : '',
    i.body !== undefined ? `Body: ${inFull(i.body)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

export const apiTools = [
  tool({
    name: 'google_discover',
    description:
      'Shows what the Google API can do. With only `service`, lists every method (name, HTTP verb, one line). With `method`, gives its parameters and the fields of its request body. Use before google_read or google_write.',
    kind: 'read',
    input: z.object({ service, method: method.optional() }),
    async run(ctx, i) {
      const d = await discovery(ctx, i.service);
      if (!i.method) {
        const out: string[] = [];
        listMethods(d, '', out);
        return { service: i.service, methods: out };
      }
      const m = findMethod(d, i.service, i.method);
      return {
        method: m.id,
        http: m.httpMethod,
        tool: m.httpMethod === 'GET' ? 'google_read' : 'google_write',
        description: m.description,
        params: Object.fromEntries(
          Object.entries(m.parameters ?? {}).map(([k, v]) => [
            k,
            `${v.location}${v.required ? ', required' : ''}, ${v.type}${v.repeated ? '[]' : ''}${v.enum ? ` (${v.enum.join('|')})` : ''}: ${firstSentence(v.description)}`,
          ]),
        ),
        body: m.request ? describeSchema(d, m.request.$ref) : undefined,
        accepts_upload: m.supportsMediaUpload || undefined,
      };
    },
  }),

  tool({
    name: 'google_read',
    description:
      'Calls any read-only (GET) Google API method on one account, e.g. drive files.list, gmail users.messages.get, calendar events.list, docs documents.get, sheets spreadsheets.values.get. Pictures come back as images.',
    kind: 'read',
    input: z.object({
      service,
      method,
      params,
      max_chars: z.number().int().min(500).max(200_000).default(30_000),
    }),
    async run(ctx, i) {
      const m = findMethod(await discovery(ctx, i.service), i.service, i.method);
      if (m.httpMethod !== 'GET')
        throw new ToolError('invalid_input', `${i.method} changes things: use google_write`);
      return call(ctx, i);
    },
  }),

  tool({
    name: 'google_write',
    description:
      'Calls any Google API method that changes something (POST, PUT, PATCH, DELETE) on one account: send mail, create or edit events, Docs, Sheets, Slides, Forms, Meet calls and contacts (service "people"), create, move, share or delete Drive files. `upload` attaches file content to methods that accept it, such as drive files.create.',
    kind: 'write',
    input: z.object({
      service,
      method,
      params,
      body: z.unknown().optional().describe('The JSON request body, if the method takes one.'),
      upload: z
        .object({
          mime_type: z.string().min(3),
          base64: z.string().optional(),
          text: z.string().optional(),
        })
        .refine((u) => (u.base64 === undefined) !== (u.text === undefined), 'give base64 or text, not both')
        .optional()
        .describe('File content to upload, as base64 or plain text.'),
      max_chars: z.number().int().min(500).max(200_000).default(20_000),
    }),
    async preview(ctx, i) {
      const m = findMethod(await discovery(ctx, i.service), i.service, i.method);
      if (m.httpMethod === 'GET')
        throw new ToolError('invalid_input', `${i.method} only reads: use google_read`);
      ctx.needs(m.scopes ?? []);
      return {
        action: `${m.httpMethod === 'DELETE' ? 'Delete' : 'Change'} in Google ${i.service}: ${i.method}`,
        summary: `As ${ctx.account.display_name ?? ctx.account.label}`,
        details: `${describeCall(i)}${i.upload ? `\nUpload: ${i.upload.mime_type}` : ''}`,
      };
    },
    run: (ctx, i) => call(ctx, i, i.upload),
  }),

  tool({
    name: 'drive_view_image',
    description: 'Shows a picture stored in Drive, as an image Claude can see (a copy up to 1600 px wide).',
    kind: 'read',
    input: z.object({ file_id: z.string().min(1) }),
    async run(ctx, { file_id }) {
      const f = await ctx.api<{
        name: string;
        mimeType: string;
        thumbnailLink?: string;
        webViewLink?: string;
      }>(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file_id)}?fields=name,mimeType,thumbnailLink,webViewLink&supportsAllDrives=true`,
      );
      if (!f.thumbnailLink)
        throw new ToolError('not_supported', `Drive has no picture for this file (${f.mimeType}).`);
      const res = await ctx.api<Response>(f.thumbnailLink.replace(/=s\d+$/, '=s1600'), {
        as: 'response',
        reauthOn401: false,
      });
      const type = (res.headers.get('Content-Type') ?? 'image/png').split(';')[0] as string;
      return new ImageResult(new Uint8Array(await res.arrayBuffer()), type, {
        name: untrusted(f.name),
        link: f.webViewLink,
      });
    },
  }),
];
