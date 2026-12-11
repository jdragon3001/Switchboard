// Drives instagram.com in a real, visible Google Chrome with its own saved profile per account,
// so every action looks like a person using the website from this computer.
// Never logs page text, usernames' messages or anything the owner wrote.
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync } from 'node:fs';
import { Blocked, NeedsLogin, NotSent, type Driver, type Message, type Thread } from './driver.ts';
import { blockSignal, loginSignal } from './pacing.ts';
import { loginLockFile, pidAlive, profileDir } from './paths.ts';

export const IG = 'https://www.instagram.com';
const IDLE_CLOSE_MS = 90_000;

const pause = (min: number, max: number) => new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));

export const launchOptions = () => ({
  channel: 'chrome',
  headless: false,
  viewport: null,
  ignoreDefaultArgs: ['--enable-automation'],
  args: ['--disable-blink-features=AutomationControlled'],
});

// A login window holds the profile; the agent must not open a second Chrome on it.
function loginInProgress(id: string): boolean {
  try {
    return pidAlive(Number(readFileSync(loginLockFile(id), 'utf8')));
  } catch {
    return false;
  }
}

// Chrome's own lock on a profile: a symlink "host-pid" that is stale when the pid is gone.
export function chromeHoldsProfile(id: string): boolean {
  const lock = `${profileDir(id)}/SingletonLock`;
  try {
    lstatSync(lock);
    const pid = Number(readlinkSync(lock).split('-').pop());
    return Number.isFinite(pid) && pidAlive(pid);
  } catch {
    return false;
  }
}

interface Session {
  ctx: BrowserContext;
  idle?: ReturnType<typeof setTimeout>;
}

async function assertNotBlocked(p: Page) {
  if (loginSignal(p.url())) throw new NeedsLogin('Instagram is asking to sign in');
  const text = await p.locator('body').innerText().catch(() => '');
  const signal = blockSignal(p.url(), text);
  if (signal) throw new Blocked(signal);
}

async function typeLikeAPerson(p: Page, text: string) {
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    if (line) await p.keyboard.type(line, { delay: 35 + Math.random() * 70 });
    if (i < lines.length - 1) await p.keyboard.press('Shift+Enter');
  }
}

export function createBrowserDriver(): Driver {
  const sessions = new Map<string, Session>();

  async function page(id: string): Promise<Page> {
    if (loginInProgress(id)) throw new NeedsLogin('a sign-in window is open for this account');
    let s = sessions.get(id);
    if (!s) {
      const dir = profileDir(id);
      mkdirSync(dir, { recursive: true });
      const ctx = await chromium.launchPersistentContext(dir, launchOptions());
      s = { ctx };
      const mine = s;
      ctx.on('close', () => {
        if (sessions.get(id) === mine) sessions.delete(id);
      });
      sessions.set(id, s);
    }
    const hasSession = (await s.ctx.cookies(IG)).some((c) => c.name === 'sessionid' && c.value);
    if (!hasSession) {
      await closeSession(id);
      throw new NeedsLogin('not signed in');
    }
    return s.ctx.pages()[0] ?? s.ctx.newPage();
  }

  async function closeSession(id: string) {
    const s = sessions.get(id);
    sessions.delete(id);
    if (s?.idle) clearTimeout(s.idle);
    await s?.ctx.close().catch(() => {});
  }

  // Close Chrome a while after the last action so the profile is free for the sign-in window.
  function touch(id: string) {
    const s = sessions.get(id);
    if (!s) return;
    if (s.idle) clearTimeout(s.idle);
    s.idle = setTimeout(() => void closeSession(id), IDLE_CLOSE_MS);
    s.idle.unref();
  }

  async function run<T>(id: string, fn: (p: Page) => Promise<T>): Promise<T> {
    try {
      return await fn(await page(id));
    } finally {
      touch(id);
    }
  }

  return {
    readInbox: (id, limit) =>
      run(id, async (p) => {
        await p.goto(`${IG}/direct/inbox/`, { waitUntil: 'domcontentloaded' });
        await pause(2500, 4000);
        await assertNotBlocked(p);
        const rows = await p.evaluate((max) => {
          const links = Array.from(document.querySelectorAll<HTMLElement>('a[href^="/direct/t/"], [role="listitem"]'));
          const out: { lines: string[]; unread: boolean }[] = [];
          for (const el of links) {
            const lines = el.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
            if (lines.length < 1) continue;
            const unread = lines.some((l) => /^unread$/i.test(l)) ||
              Array.from(el.querySelectorAll<HTMLElement>('span')).some((s) => Number(getComputedStyle(s).fontWeight) >= 600 && s.innerText.trim() === lines[1]);
            out.push({ lines: lines.filter((l) => !/^unread$/i.test(l)), unread });
            if (out.length >= max) break;
          }
          return out;
        }, limit);
        const threads: Thread[] = rows.map((r) => ({
          username: r.lines[0] ?? '',
          preview: r.lines[1] ?? '',
          unread: r.unread,
        }));
        return threads.filter((t) => t.username);
      }),

    readThread: (id, username, limit) =>
      run(id, async (p) => {
        await p.goto(`${IG}/direct/inbox/`, { waitUntil: 'domcontentloaded' });
        await pause(2500, 4000);
        await assertNotBlocked(p);
        const rows = p.locator('a[href^="/direct/t/"], [role="listitem"]');
        const idx = await rows.evaluateAll(
          (els, u) => els.findIndex((e) => (e as HTMLElement).innerText.split('\n').some((l) => l.trim().toLowerCase() === u)),
          username,
        );
        const target = idx >= 0 ? rows.nth(idx) : p.getByRole('listitem').or(p.getByRole('button')).filter({ hasText: username }).first();
        await target.click({ timeout: 10_000 }).catch(() => {
          throw new NotSent('no inbox thread found for that username');
        });
        await pause(3000, 5000);
        await assertNotBlocked(p);
        const messages = await p.evaluate((max) => {
          const main = document.querySelector<HTMLElement>('[role="main"], main') ?? document.body;
          const mid = main.getBoundingClientRect();
          const center = mid.left + mid.width / 2;
          const rows = Array.from(main.querySelectorAll<HTMLElement>('div[role="row"]'));
          const out: { from: 'me' | 'them'; text: string }[] = [];
          for (const row of rows) {
            const text = row.innerText.trim();
            if (!text) continue;
            const bubbles = Array.from(row.querySelectorAll<HTMLElement>('div[dir="auto"]')).filter((b) => b.innerText.trim());
            const bubble = bubbles.at(-1);
            if (!bubble) continue;
            const r = bubble.getBoundingClientRect();
            out.push({ from: r.left + r.width / 2 > center ? 'me' : 'them', text: bubble.innerText.trim() });
          }
          return out.slice(-max);
        }, limit);
        return messages as Message[];
      }),

    sendDm: (id, username, text, imagePath) =>
      run(id, async (p) => {
        if (imagePath && !existsSync(imagePath)) throw new NotSent('image file missing');
        await p.goto(`${IG}/direct/inbox/`, { waitUntil: 'domcontentloaded' });
        await pause(2500, 5000);
        await assertNotBlocked(p);

        await p.locator('svg[aria-label="New message"]').first().click();
        const dialog = p.getByRole('dialog');
        await dialog.locator('input[name="queryBox"]').click();
        await pause(400, 900);
        await typeLikeAPerson(p, username);
        await pause(2500, 4000);
        // Pick the result whose handle matches exactly, never a lookalike.
        const boxes = dialog.locator('input[name="IGDRecipientContactSearchResultCheckbox"]');
        const idx = await boxes.evaluateAll(
          (els, u) =>
            els.findIndex((e) => {
              let n: HTMLElement | null = e as HTMLElement;
              for (let i = 0; i < 8 && n; i++) {
                n = n.parentElement;
                if (n && n.innerText.trim().split('\n').length >= 2) break;
              }
              return !!n && n.innerText.split('\n').some((l) => l.trim().toLowerCase() === u);
            }),
          username,
        );
        if (idx < 0) throw new NotSent('no exact search result for that username');
        await boxes.nth(idx).click({ force: true });
        await pause(600, 1400);
        await dialog.getByRole('button', { name: /^chat$/i }).click();
        await pause(3000, 5000);
        await assertNotBlocked(p);

        const composer = p.locator('div[role="textbox"][contenteditable="true"]').last();
        await composer.waitFor({ timeout: 15_000 });
        await composer.click();
        await typeLikeAPerson(p, text);
        await pause(800, 2000);
        await p.keyboard.press('Enter');
        await pause(3000, 5000);
        await assertNotBlocked(p);
        if ((await composer.innerText()).trim()) throw new Error('text still in the message box; send may have failed');

        if (!imagePath) return undefined;
        // Instagram hides the photo button in a new chat until the person replies.
        const file = p.locator('input[type="file"]');
        if (!(await file.count())) return 'text sent; image NOT sent (no photo button in this chat yet - send it after they reply)';
        await file.last().setInputFiles(imagePath);
        await pause(2500, 4000);
        await p.keyboard.press('Enter');
        await pause(4000, 7000);
        await assertNotBlocked(p);
        return 'text and image sent';
      }),

    likePost: (id, url) =>
      run(id, async (p) => {
        if (!/^https:\/\/www\.instagram\.com\/(p|reel)\//.test(url)) throw new NotSent('url must be an instagram.com /p/ or /reel/ link');
        await p.goto(url, { waitUntil: 'domcontentloaded' });
        await pause(3000, 6000);
        await assertNotBlocked(p);
        if (await p.locator('svg[aria-label="Unlike"]').first().isVisible().catch(() => false)) return;
        await p.locator('svg[aria-label="Like"]').first().click();
        await pause(1500, 3000);
        await assertNotBlocked(p);
      }),

    close: async () => {
      await Promise.all([...sessions.keys()].map(closeSession));
    },
  };
}
