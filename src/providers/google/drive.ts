import { z } from 'zod';
import { truncate, untrusted } from '../../text.ts';
import { ToolError, tool } from '../kit.ts';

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

const TEXT_EXT =
  /\.(txt|md|csv|tsv|json|ya?ml|toml|xml|html?|css|js|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|sh|sql|log|ini|env\.example)$/i;

const quote = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const brief = (f: File) => ({
  id: f.id,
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
      'Searches Google Drive by file name and content. Returns id, name, type, link and modified time.',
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
      return { files: (r.files ?? []).map(brief), next_cursor: r.nextPageToken };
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
      return { files: (r.files ?? []).map(brief), next_cursor: r.nextPageToken };
    },
  }),

  tool({
    name: 'drive_read_file',
    description:
      'Reads a Drive file as text: Google Docs and Slides as plain text, Sheets as CSV (first sheet), and plain-text, CSV, Markdown or JSON files as they are. PDFs and images are not read in this version.',
    kind: 'read',
    input: z.object({
      file_id: z.string().min(1),
      max_chars: z.number().int().min(500).max(200_000).default(20_000),
    }),
    async run(ctx, { file_id, max_chars }) {
      const id = encodeURIComponent(file_id);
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
        throw new ToolError(
          'not_supported',
          `Switchboard can't read ${f.mimeType} files yet. Open it in Drive: ${f.webViewLink ?? ''}`,
        );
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
];
