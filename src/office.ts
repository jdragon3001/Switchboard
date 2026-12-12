// Reads the words out of Word, Excel and PowerPoint files. They are zip files holding XML, and both runtimes can
// already unpack those, so this needs no library.
import { decodeEntities } from './text.ts';

const MAX_UNPACKED = 12_000_000; // a small zip can unpack to something enormous

const KINDS: Record<string, 'docx' | 'xlsx' | 'pptx'> = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

export const officeKind = (name: string, type: string) =>
  KINDS[type] ??
  (/\.(docx|xlsx|pptx)$/i.exec(name)?.[1]?.toLowerCase() as 'docx' | 'xlsx' | 'pptx' | undefined);

/** Opens a zip and returns a reader for the files in it, with their names. */
function unzip(bytes: Uint8Array<ArrayBuffer>) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip file');
  const entries = new Map<string, { at: number; size: number; method: number }>();
  let p = v.getUint32(end + 16, true);
  for (let i = v.getUint16(end + 10, true); i > 0; i--) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const name = v.getUint16(p + 28, true);
    entries.set(new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + name)), {
      method: v.getUint16(p + 10, true),
      size: v.getUint32(p + 20, true),
      at: v.getUint32(p + 42, true),
    });
    p += 46 + name + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  let left = MAX_UNPACKED;
  return {
    names: [...entries.keys()],
    async read(name: string): Promise<string> {
      const e = entries.get(name);
      if (!e) return '';
      const start = e.at + 30 + v.getUint16(e.at + 26, true) + v.getUint16(e.at + 28, true);
      const packed = bytes.slice(start, start + e.size);
      const stream = new Blob([packed]).stream();
      const out = e.method === 0 ? stream : stream.pipeThrough(new DecompressionStream('deflate-raw'));
      const text = new TextDecoder();
      let s = '';
      const reader = (out as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return s + text.decode();
        left -= value.length;
        if (left < 0) {
          await reader.cancel();
          throw new Error('too large once unpacked');
        }
        s += text.decode(value, { stream: true });
      }
    },
  };
}

const strip = (xml: string) => decodeEntities(xml.replace(/<[^>]+>/g, ''));
const byNumber = (a: string, b: string) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]);
const attr = (tag: string, name: string) =>
  decodeEntities(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? '');

function cells(row: string, shared: string[]): string {
  const out: string[] = [];
  for (const [, tag = '', inner = ''] of row.matchAll(/<c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    // An empty cell is left out of the file, so the column letter says where this one goes.
    const letters = /^[A-Z]+/.exec(attr(tag, 'r'))?.[0] ?? '';
    const column = [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
    const value = strip(/<v[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? '');
    const kind = attr(tag, 't');
    const shown = kind === 's' ? (shared[Number(value)] ?? '') : kind === 'inlineStr' ? strip(inner) : value;
    if (column >= 0 && column < 500)
      out[column] = /[",\n]/.test(shown) ? `"${shown.replace(/"/g, '""')}"` : shown;
  }
  return Array.from(out, (c) => c ?? '').join(',');
}

export async function officeText(
  bytes: Uint8Array<ArrayBuffer>,
  kind: 'docx' | 'xlsx' | 'pptx',
): Promise<string> {
  const zip = unzip(bytes);
  if (kind === 'docx') {
    const xml = await zip.read('word/document.xml');
    return strip(xml.replace(/<w:tab\/>|<\/w:tc>/g, '\t').replace(/<w:br[^>]*\/>|<\/w:p>/g, '\n')).trim();
  }
  if (kind === 'pptx') {
    const slides = zip.names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber);
    const out: string[] = [];
    for (const [i, name] of slides.entries())
      out.push(`--- Slide ${i + 1} ---\n${strip((await zip.read(name)).replace(/<\/a:p>/g, '\n')).trim()}`);
    return out.join('\n\n');
  }
  const shared = [...(await zip.read('xl/sharedStrings.xml')).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    strip(m[1] ?? ''),
  );
  const links = new Map(
    [...(await zip.read('xl/_rels/workbook.xml.rels')).matchAll(/<Relationship\s[^>]*>/g)].map(([t]) => [
      attr(t, 'Id'),
      attr(t, 'Target').replace(/^\/?(xl\/)?/, 'xl/'),
    ]),
  );
  const out: string[] = [];
  for (const [tag] of (await zip.read('xl/workbook.xml')).matchAll(/<sheet\s[^>]*>/g)) {
    const xml = await zip.read(links.get(attr(tag, 'r:id')) ?? '');
    const rows = [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((m) => cells(m[1] ?? '', shared));
    out.push(`--- ${attr(tag, 'name')} ---\n${rows.join('\n')}`);
  }
  return out.join('\n\n');
}
