// One real, visible Google Chrome per account, with its own saved profile, shared by every site the Mac runs.
// Checks who is signed in after each launch, and closes Chrome when it has been idle for a while.
import { chromium, devices, type BrowserContext, type Page } from 'playwright-core';
import { lstatSync, mkdirSync, readFileSync, readlinkSync } from 'node:fs';
import { NeedsLogin } from './driver.ts';
import { timing } from './human.ts';
import { loginLockFile, pidAlive, profileDir, type SiteId } from './paths.ts';

export interface Site {
  id: SiteId;
  name: string;
  url: string;
  loginUrl: string;
  /** The cookie that exists only while someone is signed in. */
  cookie: string;
  /** The username signed in, or undefined when it cannot be told. May open another page. */
  signedIn(p: Page): Promise<string | undefined>;
  /** True on a sign-in page or a check the owner still has to finish, also when the cookie is already there. */
  signingIn?(url: string): boolean;
  /** Throws unless `owner` is the one signed in. */
  verify(p: Page, owner: string): Promise<void>;
  /** Runs once on each new browser, before the first action. */
  prepare?(p: Page): Promise<void>;
}

const IDLE_CLOSE_MS = 90_000;

export const launchOptions = () => ({
  channel: 'chrome',
  headless: false,
  viewport: null as null | { width: number; height: number },
  ignoreDefaultArgs: ['--enable-automation'],
  args: ['--disable-blink-features=AutomationControlled'],
});

// Instagram's mobile website is the only place a story can be uploaded from a browser. A context cannot
// switch to mobile after it starts, so a story job closes the account's desktop Chrome, relaunches the same
// profile with phone settings (an Android Chrome descriptor, which matches a Chromium engine), does the
// upload, closes it, and the next job reopens the desktop one.
export const MOBILE = devices['Pixel 7'];

// A login window holds the profile; the agent must not open a second Chrome on it.
function loginInProgress(site: SiteId, id: string): boolean {
  try {
    return pidAlive(Number(readFileSync(loginLockFile(site, id), 'utf8')));
  } catch {
    return false;
  }
}

// Chrome's own lock on a profile: a symlink "host-pid" that is stale when the pid is gone.
export function chromeHoldsProfile(site: SiteId, id: string): boolean {
  const lock = `${profileDir(site, id)}/SingletonLock`;
  try {
    lstatSync(lock);
    const pid = Number(readlinkSync(lock).split('-').pop());
    return Number.isFinite(pid) && pidAlive(pid);
  } catch {
    return false;
  }
}

export interface DriverOptions {
  // Tests: skip pauses and typing delays, run Chrome headless, and prepare each new context.
  fast?: boolean;
  headless?: boolean;
  onContext?: (ctx: BrowserContext, mobile: boolean) => Promise<void>;
}

interface Session {
  ctx: BrowserContext;
  mobile: boolean;
  prepared?: boolean; // the site's own page set-up ran
  verified?: boolean; // signed-in username already checked for this browser context
  idle?: ReturnType<typeof setTimeout>;
}

export function createSessions(site: Site, opts: DriverOptions = {}) {
  if (opts.fast) timing.scale = 0;
  const sessions = new Map<string, Session>();
  const owners = new Map<string, string>();

  async function page(id: string, mobile: boolean): Promise<Page> {
    if (loginInProgress(site.id, id)) throw new NeedsLogin('a sign-in window is open for this account');
    let s = sessions.get(id);
    if (s && s.mobile !== mobile) {
      await closeSession(id);
      s = undefined;
    }
    if (!s) {
      const dir = profileDir(site.id, id);
      mkdirSync(dir, { recursive: true });
      const o = launchOptions();
      const ctx = await chromium.launchPersistentContext(dir, {
        ...o,
        headless: opts.headless ?? o.headless,
        ...(mobile
          ? {
              userAgent: MOBILE.userAgent,
              viewport: MOBILE.viewport,
              deviceScaleFactor: MOBILE.deviceScaleFactor,
              isMobile: true,
              hasTouch: true,
            }
          : {}),
      });
      s = { ctx, mobile };
      const mine = s;
      ctx.on('close', () => {
        if (sessions.get(id) === mine) sessions.delete(id);
      });
      sessions.set(id, s);
      await opts.onContext?.(ctx, mobile);
    }
    const hasSession = (await s.ctx.cookies(site.url)).some((c) => c.name === site.cookie && c.value);
    if (!hasSession) {
      await closeSession(id);
      throw new NeedsLogin('not signed in');
    }
    const p = s.ctx.pages()[0] ?? (await s.ctx.newPage());
    if (!s.prepared) {
      s.prepared = true;
      await site.prepare?.(p);
    }
    return p;
  }

  async function closeSession(id: string) {
    const s = sessions.get(id);
    sessions.delete(id);
    if (s?.idle) clearTimeout(s.idle);
    await s?.ctx.close().catch(() => { /* Chrome may already be gone, which is what we want */ });
  }

  // Close Chrome a while after the last action so the profile is free for the sign-in window.
  function touch(id: string) {
    const s = sessions.get(id);
    if (!s) return;
    if (s.idle) clearTimeout(s.idle);
    s.idle = setTimeout(() => void closeSession(id), IDLE_CLOSE_MS);
    s.idle.unref();
  }

  async function run<T>(id: string, fn: (p: Page) => Promise<T>, mobile = false): Promise<T> {
    try {
      const p = await page(id, mobile);
      const s = sessions.get(id);
      if (s && !s.verified) {
        // First action after each Chrome launch: the signed-in user must be the account's owner.
        try {
          await site.verify(p, owners.get(id) ?? '');
        } catch (e) {
          await closeSession(id);
          throw e;
        }
        s.verified = true;
      }
      return await fn(p);
    } finally {
      if (mobile) await closeSession(id); // the next job reopens the desktop Chrome
      else touch(id);
    }
  }

  return {
    run,
    expectOwner: (id: string, username: string) => void owners.set(id, username),
    owner: (id: string) => owners.get(id) ?? '',
    stop: closeSession,
    close: async () => {
      await Promise.all([...sessions.keys()].map(closeSession));
    },
  };
}
