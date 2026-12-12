// Drives instagram.com in a real, visible Google Chrome with its own saved profile per account,
// so every action looks like a person using the website from this computer.
// Never logs page text, captions, comments or anything the owner wrote.
import { chromium, devices, type BrowserContext, type Page } from 'playwright-core';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync } from 'node:fs';
import { Blocked, NeedsLogin, NotSupported, type Driver, type Message } from './driver.ts';
import { buttonNamed, pause, tap, timing, typeLikeAPerson, visible } from './human.ts';
import * as ig from './ig-steps.ts';
import * as undo from './ig-undo.ts';
import { loginLockFile, pidAlive, profileDir } from './paths.ts';

export const IG = ig.IG;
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

export interface DriverOptions {
  // Tests: skip pauses and typing delays, run Chrome headless, and prepare each new context.
  fast?: boolean;
  headless?: boolean;
  onContext?: (ctx: BrowserContext, mobile: boolean) => Promise<void>;
}

interface Session {
  ctx: BrowserContext;
  mobile: boolean;
  prompts?: boolean; // closing Instagram's own pop-ups is set up
  verified?: boolean; // signed-in username already checked for this browser context
  idle?: ReturnType<typeof setTimeout>;
}

const assertNotBlocked = ig.assertNotBlocked;

export function createBrowserDriver(opts: DriverOptions = {}): Driver {
  if (opts.fast) timing.scale = 0;
  const sessions = new Map<string, Session>();
  const owners = new Map<string, string>();
  const threadCaches = new Map<string, Map<string, string>>(); // per account: username -> thread path
  const threads = (id: string) => threadCaches.get(id) ?? threadCaches.set(id, new Map()).get(id)!;

  async function page(id: string, mobile: boolean): Promise<Page> {
    if (loginInProgress(id)) throw new NeedsLogin('a sign-in window is open for this account');
    let s = sessions.get(id);
    if (s && s.mobile !== mobile) {
      await closeSession(id);
      s = undefined;
    }
    if (!s) {
      const dir = profileDir(id);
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
    const hasSession = (await s.ctx.cookies(IG)).some((c) => c.name === 'sessionid' && c.value);
    if (!hasSession) {
      await closeSession(id);
      throw new NeedsLogin('not signed in');
    }
    const p = s.ctx.pages()[0] ?? (await s.ctx.newPage());
    if (!s.prompts) {
      s.prompts = true;
      // Instagram puts this over any page, at any moment, until it is answered once (seen live 2026-12-12).
      const ask = p.getByRole('dialog').filter({ hasText: /turn on notifications/i });
      await p.addLocatorHandler(buttonNamed(ask, /^\s*not now\s*$/i).first(), (notNow) => notNow.click());
    }
    return p;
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

  async function run<T>(id: string, fn: (p: Page) => Promise<T>, mobile = false): Promise<T> {
    try {
      const p = await page(id, mobile);
      const s = sessions.get(id);
      if (s && !s.verified) {
        // First action after each Chrome launch: the signed-in user must be the account's owner.
        try {
          await ig.verifyIdentity(p, owners.get(id) ?? '');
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
    expectOwner: (id, username) => void owners.set(id, username),

    // Opening a row in the inbox would show the sender "Seen", so none is opened.
    readInbox: (id, limit, folder) => run(id, async (p) => (await undo.inboxRows(p, folder, threads(id))).slice(0, limit)),

    readThread: (id, username, limit) =>
      run(id, async (p) => {
        await undo.openThread(p, 'read_thread', username, threads(id));
        return undo.withPictures(p, (await undo.readMessages(p)).slice(-limit));
      }),

    sendDm: (id, username, text, filePath) =>
      run(id, async (p) => {
        if (filePath && !existsSync(filePath)) throw new Error('picture file missing');
        await undo.openThread(p, 'send_dm', username, threads(id));
        if (await undo.isRequest(p)) {
          throw new NotSupported('send_dm: this person is a message request you have not accepted; accept the request first. Nothing was sent');
        }

        const composer = p.locator('div[role="textbox"][contenteditable="true"]').last();
        await composer.waitFor({ timeout: 15_000 });
        // A message Instagram refuses stays on screen marked "Failed to send" and is gone after a reload.
        const failures = () => p.getByText(/^failed to send$/i).count();
        const failedBefore = await failures();
        if (text) {
          await composer.click();
          await typeLikeAPerson(p, text);
          await pause(800, 2000);
          await p.keyboard.press('Enter');
          await pause(3000, 5000);
          await assertNotBlocked(p);
          if ((await composer.innerText()).trim()) throw new Error('text still in the message box; send may have failed');
          if ((await failures()) > failedBefore) throw new Error('send_dm: Instagram refused the message ("Failed to send"); it was not sent');
          const flat = (t: string) => t.replace(/\s+/g, ' ').trim();
          const newest = (await undo.readMessages(p)).slice(-3);
          if (!newest.some((m) => m.from === 'me' && flat(m.text) === flat(text))) {
            throw new Error('send_dm: the message does not show in the conversation; it may or may not have gone out, so it was not retried');
          }
        }

        if (!filePath) return undefined;
        const notSent = (why: string) => {
          if (!text) throw new Error(`send_dm: the picture was NOT sent (${why})`);
          return `text sent; picture NOT sent (${why})`;
        };
        const file = p.locator('input[type="file"]');
        if (!(await file.count())) return notSent('this chat has no photo button yet; send it after they reply');
        await file.last().setInputFiles(filePath);
        const chip = p.locator('[aria-label^="Remove attachment"]');
        if (!(await visible(chip, 10_000))) return notSent('Instagram did not take the file');
        await pause(800, 2000);
        await tap('send_dm', 'the Send button', p.locator('[role="button"]:has([aria-label="Send"]), [role="button"][aria-label="Send"]'));
        await pause(5000, 8000);
        await assertNotBlocked(p);
        if ((await chip.count()) > 0) return notSent('it is still waiting in the message box');
        if ((await failures()) > failedBefore) return notSent('Instagram refused it; pictures are allowed only after the person accepts the chat');
        return text ? 'text and picture sent' : 'picture sent';
      }),

    likePost: (id, url) =>
      run(id, async (p) => {
        if (!/^https:\/\/www\.instagram\.com\/(p|reel)\//.test(url)) throw new Error('url must be an instagram.com /p/ or /reel/ link');
        await undo.like(p, url);
      }),

    comment: (id, url, text) =>
      run(id, async (p) => {
        await ig.openPost(p, 'comment', url);
        const box = await ig.typeComment(p, text);
        await ig.submitComment(p, box);
      }),

    post: (id, owner, files, caption) => publish(id, 'post', owner, files, caption),
    reel: (id, owner, file, caption) => publish(id, 'reel', owner, [file], caption),

    story: (id, file) => run(id, (p) => ig.storyUpload(p, file, (since) => undo.hasStorySince(p, owners.get(id) ?? '', since)), true),

    repost: (id, url) => run(id, (p) => ig.repost(p, url)),

    unlikePost: (id, url) => run(id, (p) => undo.unlike(p, url)),
    undoRepost: (id, url) => run(id, (p) => undo.undoRepost(p, url)),
    deleteComment: (id, url, text) => run(id, (p) => undo.deleteComment(p, owners.get(id) ?? '', url, text)),
    deletePost: (id, url) => run(id, (p) => undo.deletePost(p, url)),
    editCaption: (id, url, caption) => run(id, (p) => undo.editCaption(p, url, caption)),
    deleteStory: (id, which) => run(id, (p) => undo.deleteStory(p, owners.get(id) ?? '', which)),
    unsendDm: (id, username, text) => run(id, (p) => undo.unsend(p, owners.get(id) ?? '', username, text, threads(id))),
    acceptRequest: (id, username) => run(id, (p) => undo.acceptRequest(p, username, threads(id))),
    deleteRequest: (id, username) => run(id, (p) => undo.deleteRequest(p, username, threads(id))),

    stop: closeSession,
    close: async () => {
      await Promise.all([...sessions.keys()].map(closeSession));
    },
  };

  function publish(id: string, op: 'post' | 'reel', owner: string, files: string[], caption: string | undefined) {
    return run(id, async (p) => {
      const before = await ig.firstGridHref(p, owner);
      await ig.openCreate(p, op);
      await ig.chooseFiles(p, op, files);
      await ig.advanceToDetails(p, op);
      if (caption) await ig.writeCaption(p, op, caption);
      await ig.share(p, op);
      // Optional: the new post is the profile's first grid item, if it changed.
      const after = await ig.firstGridHref(p, owner).catch(() => undefined);
      return after && after !== before ? after : undefined;
    });
  }
}
