// Block and login detection. The Worker owns limits and pacing; the Mac only recognises when
// Instagram pushes back, so it can report `blocked` and stop.

const BLOCK_SIGNALS = [
  /try again later/i,
  /action blocked/i,
  /we restrict certain activity/i,
  /suspicious (login|activity)/i,
  /your account has been (disabled|suspended)/i,
  /confirm it'?s you/i,
  /we limit how often/i,
];

// The login page means the session is gone, which is not a block.
export function loginSignal(url: string): boolean {
  return /\/accounts\/login/.test(url);
}

export function blockSignal(url: string, pageText: string): string | null {
  if (/\/challenge\/|\/accounts\/suspended/.test(url)) return `redirected to ${new URL(url).pathname}`;
  const hit = BLOCK_SIGNALS.find((r) => r.test(pageText));
  return hit ? `page says "${pageText.match(hit)?.[0]}"` : null;
}
