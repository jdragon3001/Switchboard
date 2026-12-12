import { z } from 'zod';
import { fileLines, fileType, loadFile, viewFile } from '../../files.ts';
import { truncate, untrusted } from '../../text.ts';
import { type CallCtx, fileArg, fileRef, type StoredFile, ToolError, tool } from '../kit.ts';

const API = 'https://www.googleapis.com/drive/v3/files';
const FIELDS = 'nextPageToken,files(id,name,mimeType,webViewLink,modifiedTime,size,owners(displayName))';
const SHARED = 'supportsAllDrives=true&includeItemsFromAllDrives=true';

const TYPES: Record<string, string> = {
  doc: 'application/vnd.google-apps.document',
  sheet: 'application/vnd.google-apps.spreadsheet',
  slides: 'application/vnd.google-apps.presentation',
  folder: 'application/vnd.google-apps.folder',
  pdf: 'application/pdf',
};

/** Google Workspace files are exported; these are the formats Switchboard asks for. */
const EXPORTS: Record<string, string> = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
  'application/vnd.google-apps.drawing': 'image/svg+xml',
};

interface File {
  id: string;
  name: string;
  mimeType: string;
  webViewLink?: string;
  modifiedTime?: string;
  size?: string;
  owners?: { displayName: string }[];
}

/** How a Google file leaves Drive when it is sent or downloaded as a file. */
const AS_FILE: Record<string, [string, string]> = {
  'application/vnd.google-apps.document': ['.pdf', 'application/pdf'],
  'application/vnd.google-apps.presentation': ['.pdf', 'application/pdf'],
  'application/vnd.google-apps.drawing': ['.png', 'image/png'],
  'application/vnd.google-apps.spreadsheet': [
    '.xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ],
};

export async function openDriveFile(ctx: CallCtx, fileId: string): Promise<StoredFile> {
  const url = `${API}/${encodeURIComponent(fileId)}`;
  const f = await ctx.api<File & { thumbnailLink?: string }>(
    `${url}?fields=id,name,mimeType,size,webViewLink,thumbnailLink&supportsAllDrives=true`,
  );
  const as = AS_FILE[f.mimeType];
  if (!as && f.mimeType.startsWith('application/vnd.google-apps.'))
    throw new ToolError('not_supported', `${f.name} cannot be taken out of Drive as a file.`);
  const thumb = f.thumbnailLink;
  return {
    name: as ? `${f.name}${as[0]}` : f.name,
    type: as ? as[1] : fileType(f.name, f.mimeType),
    size: f.size ? Number(f.size) : undefined,
    link: f.webViewLink,
    open: () =>
      ctx.api<Response>(
        as
          ? `${url}/export?mimeType=${encodeURIComponent(as[1])}`
          : `${url}?alt=media&supportsAllDrives=true`,
        { as: 'response' },
      ),
    ...(thumb
      ? {
          small: () =>
            ctx.api<Response>(thumb.replace(/=s\d+$/, '=s1600'), { as: 'response', reauthOn401: false }),
        }
      : {}),
  };
}

const TEXT_EXT =
  /\.(txt|md|csv|tsv|json|ya?ml|toml|xml|html?|css|js|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|sh|sql|log|ini|env\.example)$/i;

const quote = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const brief = (ctx: CallCtx, f: File) => ({
  id: f.id,
  file: f.mimeType === TYPES.folder ? undefined : fileRef(ctx, `drive/${f.id}`),
  name: f.name,
  type: Object.entries(TYPES).find(([, m]) => m === f.mimeType)?.[0] ?? f.mimeType,
  link: f.webViewLink,
  modified: f.modifiedTime,
  owner: f.owners?.[0]?.displayName,
});

export const driveTools = [
  tool({
    name: 'drive_search',
    description:
      'Searches Google Drive by file name and content. Returns id, name, type, link and modified time, and a `file` id that view_file and the sending tools take.',
    kind: 'read',
    allAccounts: true,
    input: z.object({
      query: z.string().min(1).describe('Words to find in file names or contents.'),
      type: z.enum(['doc', 'sheet', 'slides', 'folder', 'pdf', 'image']).optional(),
      max_results: z.number().int().min(1).max(50).default(20),
      cursor: z.string().optional(),
    }),
    async run(ctx, { query, type, max_results, cursor }) {
      let q = `(name contains ${quote(query)} or fullText contains ${quote(query)}) and trashed = false`;
      if (type === 'image') q += " and mimeType contains 'image/'";
      else if (type) q += ` and mimeType = ${quote(TYPES[type] as string)}`;
      const p = new URLSearchParams({
        q,
        pageSize: String(max_results),
        fields: FIELDS,
        corpora: 'allDrives',
      });
      if (cursor) p.set('pageToken', cursor);
      const r = await ctx.api<{ files?: File[]; nextPageToken?: string }>(`${API}?${p}&${SHARED}`);
      return { files: (r.files ?? []).map((f) => brief(ctx, f)), next_cursor: r.nextPageToken };
    },
  }),

  tool({
    name: 'drive_list_folder',
    description: 'Lists the files in a Google Drive folder. Leave folder_id empty for My Drive.',
    kind: 'read',
    input: z.object({
      folder_id: z.string().default('root'),
      max_results: z.number().int().min(1).max(100).default(50),
      cursor: z.string().optional(),
    }),
    async run(ctx, { folder_id, max_results, cursor }) {
      const p = new URLSearchParams({
        q: `${quote(folder_id)} in parents and trashed = false`,
        pageSize: String(max_results),
        fields: FIELDS,
        orderBy: 'folder,name',
      });
      if (cursor) p.set('pageToken', cursor);
      const r = await ctx.api<{ files?: File[]; nextPageToken?: string }>(`${API}?${p}&${SHARED}`);
      return { files: (r.files ?? []).map((f) => brief(ctx, f)), next_cursor: r.nextPageToken };
    },
  }),

  tool({
    name: 'drive_read_file',
    description:
      'Reads a Drive file as text: Google Docs and Slides as plain text, Sheets as CSV (first sheet), plain-text, CSV, Markdown or JSON files as they are, and PDFs, pictures, Word, Excel and PowerPoint files the way view_file shows them.',
    kind: 'read',
    input: z.object({
      file_id: z.string().min(1),
      max_chars: z.number().int().min(500).max(200_000).default(20_000),
    }),
    async run(ctx, { file_id, max_chars }) {
      const id = encodeURIComponent(file_id);
      const whole = () => viewFile(ctx.env, fileRef(ctx, `drive/${file_id}`), max_chars);
      const f = await ctx.api<File>(
        `${API}/${id}?fields=id,name,mimeType,size,webViewLink&supportsAllDrives=true`,
      );
      const exportAs = EXPORTS[f.mimeType];
      let text: string;
      if (exportAs) {
        text = await ctx.api<string>(`${API}/${id}/export?mimeType=${encodeURIComponent(exportAs)}`, {
          as: 'text',
        });
      } else if (/^text\/|^application\/(json|xml|csv)/.test(f.mimeType) || TEXT_EXT.test(f.name)) {
        if (Number(f.size ?? 0) > 5_000_000)
          throw new ToolError('not_supported', 'The file is over 5 MB. Open it in Drive instead.');
        text = await ctx.api<string>(`${API}/${id}?alt=media&supportsAllDrives=true`, { as: 'text' });
      } else {
        return whole();
      }
      return {
        id: f.id,
        name: f.name,
        type: f.mimeType,
        link: f.webViewLink,
        content: untrusted(truncate(text.replace(/\r\n/g, '\n'), max_chars)),
      };
    },
  }),

  tool({
    name: 'drive_upload_file',
    description: 'Saves a picture or file in Google Drive, in My Drive or a folder.',
    kind: 'write',
    input: z.object({
      file: fileArg,
      folder_id: z.string().min(1).optional().describe('Left out, it goes in My Drive.'),
    }),
    async preview(ctx, i) {
      const folder = i.folder_id
        ? `the folder "${(await ctx.api<File>(`${API}/${encodeURIComponent(i.folder_id)}?fields=name&supportsAllDrives=true`)).name}"`
        : 'My Drive';
      return {
        action: 'Save a file in Google Drive',
        summary: `${i.file.name} in ${folder}, as ${ctx.account.display_name ?? ctx.account.label}`,
        details: `In: ${folder}\n${await fileLines(ctx.env, [i.file])}`,
      };
    },
    async run(ctx, i) {
      const f = await loadFile(ctx.env, i.file);
      const b = `sb${crypto.randomUUID()}`;
      const about = JSON.stringify({ name: f.name, ...(i.folder_id ? { parents: [i.folder_id] } : {}) });
      const made = await ctx.api<File>(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,webViewLink',
        {
          method: 'POST',
          headers: { 'Content-Type': `multipart/related; boundary=${b}` },
          body: new Blob([
            `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${about}\r\n--${b}\r\nContent-Type: ${f.type}\r\n\r\n`,
            f.bytes,
            `\r\n--${b}--`,
          ]),
        },
      );
      return { ...brief(ctx, made), note: 'Saved.' };
    },
  }),
];
