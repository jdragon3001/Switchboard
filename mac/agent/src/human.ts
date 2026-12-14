// Human-like pauses and typing, plus small helpers that fail with a message naming the step.
// Messages say which step failed and never include captions or comment text.
import type { Locator, Page } from 'playwright-core';

// Tests set the scale to 0 so pauses and typing delays do not slow them down.
export const timing = { scale: 1 };

export const pause = (min: number, max: number) =>
  new Promise((r) => setTimeout(r, timing.scale * (min + Math.random() * (max - min))));

// Playwright's own delay is one fixed number that only holds each key down, so every key gets its own hold and gap here.
export async function typeLikeAPerson(p: Page, text: string, delay: [number, number] = [35, 105]) {
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    for (const key of line) {
      const ms = delay[0] + Math.random() * (delay[1] - delay[0]);
      const hold = ms * (0.3 + Math.random() * 0.4);
      await p.keyboard.type(key, { delay: timing.scale * hold });
      await pause(ms - hold, ms - hold);
      if (key === ' ') await pause(20, 180);
    }
    if (i < lines.length - 1) await p.keyboard.press('Shift+Enter');
  }
}

// Waits for the first match to be visible, or fails as "<op>: could not find <what>".
export async function need(op: string, what: string, loc: Locator, timeoutMs = 10_000): Promise<Locator> {
  const first = loc.filter({ visible: true }).first(); // the first visible match, not the first in the page
  try {
    await first.waitFor({ state: 'visible', timeout: timeoutMs });
  } catch {
    throw new Error(`${op}: could not find ${what}`);
  }
  return first;
}

export async function tap(op: string, what: string, loc: Locator, timeoutMs = 10_000): Promise<void> {
  const el = await need(op, what, loc, timeoutMs);
  try {
    await el.click({ timeout: 5000 });
  } catch {
    throw new Error(`${op}: found ${what} but could not click it`);
  }
}

export async function visible(loc: Locator, timeoutMs = 1500): Promise<boolean> {
  return loc.filter({ visible: true }).first().waitFor({ state: 'visible', timeout: timeoutMs }).then(() => true, () => false);
}

// A button or button-like element whose whole text is `text` (Instagram uses divs with role=button). The text may
// appear twice: an icon inside the button can repeat it as its hidden title.
export const buttonNamed = (scope: Page | Locator, text: RegExp | string): Locator => {
  const re = typeof text === 'string' ? new RegExp(`^\\s*(?:${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*){1,2}$`, 'i') : text;
  return scope.locator('button, [role="button"], [role="menuitem"], a').filter({ hasText: re });
};
