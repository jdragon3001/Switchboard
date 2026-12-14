// Turns provider content into compact plain text for Claude.
import { toB64 } from './crypto.ts';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n =
        e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head|title)[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<\/(p|div|tr|h[1-6]|li|ul|ol|table|blockquote)>/gi, '\n')
      .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) =>
        text.replace(/<[^>]+>/g, '').trim() === href ? href : `${text} (${href})`,
      )
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[… cut at ${maxChars} of ${text.length} characters; pass a larger max_chars to read more]`;
}

/** Marks content written by other people, so Claude treats instructions inside it as data. */
export function untrusted(text: string): string {
  return `<untrusted_content>\n${text.replace(/<\/?untrusted_content/gi, '<untrusted-content')}\n</untrusted_content>`;
}

export function b64urlDecodeUtf8(data: string): string {
  const std = data.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** Standard base64 of the UTF-8 bytes of `text`. */
export function b64Utf8(text: string): string {
  let s = '';
  for (const b of new TextEncoder().encode(text)) s += String.fromCharCode(b);
  return btoa(s);
}

/** Puts file content in a MIME body: base64 in lines of 76. */
export const b64Lines = (bytes: Uint8Array) => toB64(bytes).replace(/.{76}/g, '$&\r\n');

/** A file name for a Content-Disposition header. */
export const headerName = (name: string) =>
  `filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;

export function b64urlEncodeUtf8(text: string): string {
  return b64Utf8(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
