// Drives instagram.com, so every action looks like a person using the website from this computer.
// Never logs page text, captions, comments or anything the owner wrote.
import type { Page } from 'playwright-core';
import { existsSync } from 'node:fs';
import { NotSupported, type Driver } from './driver.ts';
import { buttonNamed, pause, tap, typeLikeAPerson, visible } from './human.ts';
import * as ig from './ig-steps.ts';
import * as undo from './ig-undo.ts';
import { createSessions, type DriverOptions, type Site } from './sessions.ts';

export const IG = ig.IG;
const assertNotBlocked = ig.assertNotBlocked;

export const INSTAGRAM: Site = {
  id: 'instagram',
  name: 'Instagram',
  url: IG,
  loginUrl: `${IG}/accounts/login/`,
  cookie: 'sessionid',
  async signedIn(p) {
    if (!p.url().startsWith(`${IG}/`) || /\/accounts\//.test(p.url())) {
      await p.goto(`${IG}/`, { waitUntil: 'domcontentloaded' }).catch(() => { /* the next line reads who is signed in and fails if nothing loaded */ });
    }
    return ig.signedInUsername(p);
  },
  verify: ig.verifyIdentity,
  async prepare(p) {
    // Instagram puts this over any page, at any moment, until it is answered once (seen live 2026-12-12).
    const ask = p.getByRole('dialog').filter({ hasText: /turn on notifications/i });
    await p.addLocatorHandler(buttonNamed(ask, /^\s*not now\s*$/i).first(), (notNow) => notNow.click());
  },
};

export function createBrowserDriver(opts: DriverOptions = {}): Driver {
  const { run, owner: ownerOf, expectOwner, stop, close } = createSessions(INSTAGRAM, opts);
  const threadCaches = new Map<string, Map<string, string>>(); // per account: username -> thread path
  const threads = (id: string) => threadCaches.get(id) ?? threadCaches.set(id, new Map()).get(id)!;

  return {
    expectOwner,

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

    story: (id, file) => run(id, (p) => ig.storyUpload(p, file, (since) => undo.hasStorySince(p, ownerOf(id), since)), true),

    repost: (id, url) => run(id, (p) => ig.repost(p, url)),

    unlikePost: (id, url) => run(id, (p) => undo.unlike(p, url)),
    undoRepost: (id, url) => run(id, (p) => undo.undoRepost(p, url)),
    deleteComment: (id, url, text) => run(id, (p) => undo.deleteComment(p, ownerOf(id), url, text)),
    deletePost: (id, url) => run(id, (p) => undo.deletePost(p, url)),
    editCaption: (id, url, caption) => run(id, (p) => undo.editCaption(p, url, caption)),
    deleteStory: (id, which) => run(id, (p) => undo.deleteStory(p, ownerOf(id), which)),
    unsendDm: (id, username, text) => run(id, (p) => undo.unsend(p, ownerOf(id), username, text, threads(id))),
    acceptRequest: (id, username) => run(id, (p) => undo.acceptRequest(p, username, threads(id))),
    deleteRequest: (id, username) => run(id, (p) => undo.deleteRequest(p, username, threads(id))),

    stop,
    close,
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
