// Files in every app, behind one kind of id. A tool that lists files gives each a `file` id such as
// "slack:<account>:F123"; view_file shows any of them to Claude, and every tool that sends files takes one, so a
// file goes from one app to another without passing through Claude.
import type { Hono } from 'hono';
import type { AppEnv } from './app.ts';
import type { Env } from './config.ts';
import { b64url, fromB64, hmac, randomToken, safeEqual, toB64 } from './crypto.ts';
import * as repo from './db.ts';
import { officeKind, officeText } from './office.ts';
import { uploadPage } from './pages.ts';
import {
  CallCtx,
  type FileArg,
  ImageResult,
  type Provider,
  Shown,
  type StoredFile,
  ToolError,
} from './providers/kit.ts';
import { headerName, htmlToText, truncate, untrusted } from './text.ts';

/** The most a Worker can comfortably hold in memory next to its encoded copy. */
export const MAX_FILE_BYTES = 20_000_000;
const MAX_IMAGE_BYTES = 3_500_000;
const MAX_PDF_BYTES = 5_000_000;
/** Above this a smaller copy is used when the app offers one: chats refuse very large tool results. */
const BIG_IMAGE_BYTES = 700_000;
const LINK_MS = 60 * 60 * 1000;
const IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  json: 'application/json',
  zip: 'application/zip',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const GENERIC = 'application/octet-stream';
const plainType = (t: string | null | undefined) => (t ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

/** The type a service gives, or the one the file name suggests when it gives none. */
export function fileType(name: string, given?: string | null): string {
  const t = plainType(given);
  if (/^[\w.+-]+\/[\w.+-]+$/.test(t) && t !== GENERIC && t !== 'binary/octet-stream') return t;
  return TYPES[/\.(\w+)$/.exec(name)?.[1]?.toLowerCase() ?? ''] ?? GENERIC;
}

const isText = (type: string, name: string) =>
  /^text\/|^application\/(json|xml|csv|javascript|x-yaml|yaml|sql)|\+(json|xml)$/.test(type) ||
  (type === GENERIC &&
    /\.(ya?ml|toml|tsx?|jsx?|css|py|rb|go|rs|java|kt|swift|sh|sql|log|ini|env\.example|tsv)$/i.test(name));

const size = (n: number) =>
  n < 1000 ? `${n} bytes` : n < 1e6 ? `${Math.round(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`;

/** A file known only by its address: its type comes with the download, so that has begun already. */
export function opened(res: Response, link: string, name?: string): StoredFile {
  let called = name ?? (decodeURIComponent(new URL(link).pathname.split('/').pop() ?? '') || 'file');
  const type = fileType(called, res.headers.get('Content-Type'));
  const ext = Object.entries(TYPES).find(([, t]) => t === type)?.[0];
  if (!/\.\w{2,5}$/.test(called) && ext) called += `.${ext}`;
  return {
    name: called,
    type,
    size: Number(res.headers.get('Content-Length')) || undefined,
    link,
    open: async () => res,
    close: () =>
      void res.body?.cancel().catch(() => {
        // Nobody reads this download any more, so a failure to stop it changes nothing.
      }),
  };
}

/** Finds a file from its id, and says in words where it is. */
export async function findFile(
  env: Env,
  ref: string,
): Promise<{ file: StoredFile; where: string; account?: repo.Account; provider?: Provider }> {
  const bad = () =>
    new ToolError('invalid_input', `"${ref.slice(0, 100)}" is not a file id. Copy one from a tool's result.`);
  if (ref.startsWith('upload:')) {
    const u = await repo.getUpload(env.db, ref.slice(7));
    if (!u)
      throw new ToolError(
        'invalid_input',
        'That upload does not exist, or is over a day old. Upload it again.',
      );
    return {
      where: 'an upload',
      file: { ...u, open: async () => new Response(await repo.readUpload(env.db, env.keys, u)) },
    };
  }
  if (ref.startsWith('https://'))
    return { where: 'a public link', file: opened(await openLink(env, ref), ref) };
  const [, app = '', id = '', rest = ''] = /^(\w+):([\w-]+):(.+)$/s.exec(ref) ?? [];
  // Loaded here because the providers themselves import this file.
  const { providerById } = await import('./providers/index.ts');
  const provider = providerById(app);
  if (!provider?.file) throw bad();
  const account = await repo.getAccount(env.db, id);
  if (!account || account.provider !== app) throw bad();
  const ctx = new CallCtx(env, provider, account);
  if (account.status === 'needs_reauth') throw new ToolError('needs_reauth', ctx.reauthMessage());
  return {
    file: await provider.file(ctx, rest),
    where: `${provider.displayName}, ${account.label}`,
    account,
    provider,
  };
}

async function bytesOf(res: Response, max: number, name: string): Promise<Uint8Array<ArrayBuffer>> {
  const tooBig = () => new ToolError('not_supported', `${name} is over ${size(max)}.`);
  if (Number(res.headers.get('Content-Length') ?? 0) > max) {
    await res.body?.cancel();
    throw tooBig();
  }
  // A missing length is common, so count while reading instead of trusting it.
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = (res.body as ReadableStream<Uint8Array> | null)?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw tooBig();
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Fetches a public link. Switchboard can run inside a private network, so addresses and local names are refused. */
async function openLink(env: Env, link: string): Promise<Response> {
  let url = new URL(link);
  for (let hop = 0; hop < 5; hop++) {
    const host = url.hostname.replace(/\.$/, '');
    if (
      url.protocol !== 'https:' ||
      !host.includes('.') ||
      /^[\d.]+$|:|\.(local|internal|localhost|localdomain|lan|home|corp|arpa)$/.test(host) ||
      (env.isPublicHost && !(await env.isPublicHost(host)))
    )
      throw new ToolError('invalid_input', 'A link must be a public https address.');
    const res = await env.fetch(url.href, { redirect: 'manual' });
    const to = res.status >= 300 && res.status < 400 ? res.headers.get('Location') : null;
    if (!to) {
      if (!res.ok) throw new ToolError('invalid_input', `The link answered HTTP ${res.status}.`);
      return res;
    }
    await res.body?.cancel();
    url = new URL(to, url);
  }
  throw new ToolError('invalid_input', 'The link redirects too often.');
}

export interface LoadedFile {
  name: string;
  type: string;
  bytes: Uint8Array<ArrayBuffer>;
}

/** Fetches a file a tool was asked to send, from wherever it is. */
export async function loadFile(env: Env, f: FileArg, max = MAX_FILE_BYTES): Promise<LoadedFile> {
  if (f.text !== undefined)
    return {
      name: f.name,
      type: fileType(f.name, 'text/plain'),
      bytes: new Uint8Array(new TextEncoder().encode(f.text)),
    };
  if (f.base64 !== undefined) return { name: f.name, type: fileType(f.name), bytes: fromB64(f.base64) };
  if (f.url !== undefined) {
    const res = await openLink(env, f.url);
    const type = fileType(f.name, res.headers.get('Content-Type'));
    return { name: f.name, type, bytes: await bytesOf(res, max, f.name) };
  }
  const { file } = await findFile(env, f.file ?? '');
  if (file.size && file.size > max)
    throw new ToolError('not_supported', `${f.name} is ${size(file.size)}; the limit here is ${size(max)}.`);
  return { name: f.name, type: file.type, bytes: await bytesOf(await file.open(), max, f.name) };
}

export async function loadFiles(env: Env, files: FileArg[], max = MAX_FILE_BYTES): Promise<LoadedFile[]> {
  const out: LoadedFile[] = [];
  let left = max;
  for (const f of files) {
    const got = await loadFile(env, f, left);
    left -= got.bytes.length;
    out.push(got);
  }
  return out;
}

/** One line per file for the owner: what it is, how big, and where it comes from. */
export async function fileLines(env: Env, files: FileArg[] = []): Promise<string> {
  const lines = await Promise.all(
    files.map(async (f) => {
      if (f.text !== undefined) return `File: ${f.name}, holding:\n${f.text}`;
      if (f.base64 !== undefined) return `File: ${f.name} (${size(Math.floor(f.base64.length * 0.75))})`;
      if (f.url !== undefined) return `File: ${f.name}, from ${f.url}`;
      const { file, where } = await findFile(env, f.file ?? '');
      file.close?.();
      const was = file.name !== f.name ? `"${file.name}" ` : '';
      return `File: ${f.name}, from ${was}in ${where} (${file.type}${file.size ? `, ${size(file.size)}` : ''})`;
    }),
  );
  return lines.join('\n');
}

const sign = (env: Env, what: string) => hmac(env.keys, what);

async function downloadLink(env: Env, ref: string, name: string): Promise<string> {
  const id = b64url(new TextEncoder().encode(ref));
  const until = Date.now() + LINK_MS;
  const sig = await sign(env, `file:${id}:${until}`);
  return `${env.config.PUBLIC_URL}/file/${id}/${until}/${sig}/${encodeURIComponent(name.replace(/[/\\]/g, '_') || 'file')}`;
}

/** Shows a file to Claude: pictures as pictures, documents as text, and a download link for all of them. */
export async function viewFile(env: Env, ref: string, maxChars: number): Promise<Shown> {
  const { file, where } = await findFile(env, ref);
  const about: Record<string, unknown> = {
    file: ref,
    name: untrusted(file.name),
    type: file.type,
    size: file.size ? size(file.size) : undefined,
    from: where,
    link: file.link,
    download_url: await downloadLink(env, ref, file.name),
    download_note: 'Works for an hour, for anyone who has it. Give it to the owner, or fetch it.',
  };
  const { name, type } = file;

  const small = async (note: string) => {
    if (!file.small) return undefined;
    const res = await file.small();
    const t = plainType(res.headers.get('Content-Type'));
    const bytes = await bytesOf(res, MAX_IMAGE_BYTES, name);
    return IMAGES.has(t) ? new ImageResult(bytes, t, { ...about, note }) : undefined;
  };

  /** The whole file, or nothing when it is too large. Some services never say how large a file is. */
  const upTo = async (max: number) => {
    if ((file.size ?? 0) > max) return undefined;
    const res = await file.open();
    return bytesOf(res, max, name).catch((e) => {
      if (e instanceof ToolError && e.code === 'not_supported') return undefined;
      throw e;
    });
  };

  if (type.startsWith('image/') && type !== 'image/svg+xml') {
    if (!IMAGES.has(type) || (file.size ?? 0) > BIG_IMAGE_BYTES) {
      const copy = await small('A smaller copy of the picture.');
      if (copy) return copy;
    }
    if (IMAGES.has(type)) {
      const bytes = await upTo(MAX_IMAGE_BYTES);
      if (bytes) return new ImageResult(bytes, type, about);
      const copy = await small('A smaller copy of the picture.');
      if (copy) return copy;
    }
    return new Shown([], { ...about, note: 'Claude cannot show this picture here. Use the download link.' });
  }

  const office = officeKind(name, type);
  if (office || type === 'application/pdf' || isText(type, name)) {
    const pdf = type === 'application/pdf';
    const bytes = await upTo(pdf ? MAX_PDF_BYTES : MAX_FILE_BYTES);
    const preview = pdf ? await small('').catch(() => undefined) : undefined;
    if (!bytes)
      return new Shown(preview?.blocks ?? [], {
        ...about,
        note: `Too large to read here. Use the download link.${preview ? ' The picture is its first page.' : ''}`,
      });
    if (pdf) {
      return new Shown(
        [
          {
            type: 'resource',
            resource: {
              uri: `switchboard://file/${encodeURIComponent(name)}`,
              mimeType: type,
              blob: toB64(bytes),
            },
          },
          ...(preview?.blocks ?? []),
        ],
        { ...about, note: `The PDF is attached${preview ? ', with a picture of its first page' : ''}.` },
      );
    }
    let text: string;
    try {
      text = office ? await officeText(bytes, office) : new TextDecoder().decode(bytes);
    } catch {
      return new Shown([], { ...about, note: 'The file could not be read. Use the download link.' });
    }
    if (type === 'text/html') text = htmlToText(text);
    return new Shown([], { ...about, content: untrusted(truncate(text.replace(/\r\n/g, '\n'), maxChars)) });
  }
  return new Shown([], {
    ...about,
    note: 'Claude cannot look inside this kind of file. It can still be sent on with its file id, or downloaded.',
  });
}

/** A one-time address that takes one file, for files too big to pass through the chat. */
export async function uploadLink(env: Env) {
  const id = randomToken(16);
  const until = Date.now() + LINK_MS;
  const url = `${env.config.PUBLIC_URL}/upload/${id}/${until}/${await sign(env, `upload:${id}:${until}`)}`;
  return {
    file: `upload:${id}`,
    upload_url: url,
    command: `curl -sS -T '<path>' '${url}?name=<file name>'`,
    note: `Takes one file up to ${size(MAX_FILE_BYTES)}, within an hour; it is deleted after a day. If you can run commands on the computer that has the file, use the command. Otherwise give the owner the address: it opens a page where they choose the file. Then pass \`file\` to the tool that sends it.`,
  };
}

const valid = async (env: Env, what: string, until: string, sig: string) =>
  Number(until) > Date.now() && safeEqual(await sign(env, `${what}:${until}`), sig);

export function fileRoutes(app: Hono<AppEnv>): void {
  app.get('/file/:id/:until/:sig/:name?', async (c) => {
    const env = c.var.env;
    const { id, until, sig } = c.req.param();
    if (!(await valid(env, `file:${id}`, until, sig))) return c.text('This link has expired.', 404);
    try {
      const { file } = await findFile(env, new TextDecoder().decode(fromB64(id)));
      const res = await file.open();
      // Always a download, never a page: the file's writer must not get to run anything on this address.
      return new Response(res.body, {
        headers: {
          'Content-Type': file.type,
          'Content-Disposition': `attachment; ${headerName(file.name)}`,
          'Cache-Control': 'no-store',
        },
      });
    } catch (e) {
      return c.text(e instanceof ToolError ? e.message : 'The file could not be fetched.', 502);
    }
  });

  app.get('/upload/:id/:until/:sig', async (c) => {
    const { id, until, sig } = c.req.param();
    const ok = await valid(c.var.env, `upload:${id}`, until, sig);
    const used = ok && (await repo.getUpload(c.var.env.db, id));
    return c.html(uploadPage(!ok ? 'expired' : used ? 'done' : 'ready'), ok ? 200 : 404);
  });

  app.on(['PUT', 'POST'], '/upload/:id/:until/:sig', async (c) => {
    const env = c.var.env;
    const { id, until, sig } = c.req.param();
    if (!(await valid(env, `upload:${id}`, until, sig))) return c.text('This link has expired.', 404);
    // The browser's form and curl both send the length.
    const length = Number(c.req.header('Content-Length') ?? 0);
    if (!length || length > MAX_FILE_BYTES + 10_000)
      return c.text(`Send one file of up to ${size(MAX_FILE_BYTES)}.`, 413);
    let name = c.req.query('name') ?? 'file';
    let type = c.req.header('Content-Type');
    let bytes: Uint8Array<ArrayBuffer>;
    const page = c.req.method === 'POST' && plainType(type) === 'multipart/form-data';
    if (page) {
      const f = (await c.req.formData()).get('file');
      if (!(f instanceof File) || !f.size) return c.html(uploadPage('ready'), 400);
      name = f.name;
      type = f.type;
      bytes = new Uint8Array(await f.arrayBuffer());
    } else bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_FILE_BYTES)
      return c.text(`Send one file of up to ${size(MAX_FILE_BYTES)}.`, 413);
    name = name.slice(0, 200);
    // curl calls a POSTed body a form; only the file's name says what it is.
    const given = plainType(type) === 'application/x-www-form-urlencoded' ? '' : type;
    const saved = await repo.saveUpload(env.db, env.keys, { id, name, type: fileType(name, given), bytes });
    if (page) return c.html(uploadPage(saved ? 'done' : 'expired'), saved ? 200 : 409);
    return saved
      ? c.json({ file: `upload:${id}`, name, size: bytes.length })
      : c.text('This link was used already.', 409);
  });
}
