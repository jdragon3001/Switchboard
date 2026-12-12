// Undo and edit ops (unlike, undo repost, delete comment/post/story, edit caption, unsend DM) and the thread
// lookup by username. Each step is a small named function with a message saying which step failed.
// Every destructive step: only acts on the owner's own content, matches text exactly, handles an expected
// confirm dialog, then VERIFIES the target is gone; if unsure it fails and never retries.
// Menus were checked live without choosing anything; confirm dialogs and the verification pages were not.
import type { Locator, Page, Response } from 'playwright-core';
import { Blocked, NotSupported, type ChatMedia, type Folder, type Message, type Thread } from './driver.ts';
import { buttonNamed, need, pause, tap, typeLikeAPerson, visible } from './human.ts';
import { IG, assertNotBlocked, openPost, postPage } from './ig-steps.ts';

const handleOf = (u: string) => u.trim().replace(/^@/, '').toLowerCase();
const TARGET = '[data-sb-target="1"]';

// After choosing a destructive item, Instagram may ask again with a button of the same verb inside a dialog.
async function confirmIfAsked(p: Page, verb: string) {
  await pause(800, 1500);
  const b = buttonNamed(p.getByRole('dialog'), verb);
  if (await visible(b, 3000)) await b.filter({ visible: true }).first().click();
  await pause(1500, 3000);
  // Instagram may navigate by itself after a delete; let that finish before the next step.
  await new Promise((r) => setTimeout(r, 300));
  await p.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
}

// ---------- like and unlike ----------

// The post's own action bar: the section holding the Comment icon (the account's own posts show no Share icon).
// The whole page is a section too, hence the innermost one. Comment hearts also say "Like" and can come first on the page, so nothing outside this section is touched.
const actionBar = (p: Page) => p.locator('section:not(:has(section))').filter({ has: p.locator('svg[aria-label="Comment"]') }).first();

export async function like(p: Page, url: string): Promise<void> {
  await openPost(p, 'like_post', url);
  const bar = actionBar(p);
  if (!(await visible(bar, 8000))) throw new Error("like_post: could not find the post's action bar");
  if (await visible(bar.locator('svg[aria-label="Unlike"]'), 1500)) return;
  await tap('like_post', 'the Like icon', bar.locator('svg[aria-label="Like"]'));
  await pause(1500, 3000);
  await assertNotBlocked(p);
  if (!(await visible(bar.locator('svg[aria-label="Unlike"]'), 5000))) {
    throw new Error('like_post: the icon did not change; it may or may not have gone through, so it was not retried');
  }
}

export async function unlike(p: Page, url: string): Promise<string | undefined> {
  await openPost(p, 'unlike_post', url);
  const bar = actionBar(p);
  if (!(await visible(bar, 8000))) throw new Error("unlike_post: could not find the post's action bar");
  const unlikeIcon = bar.locator('svg[aria-label="Unlike"]');
  if (!(await visible(unlikeIcon, 1500))) {
    if (await visible(bar.locator('svg[aria-label="Like"]'), 1500)) return 'was not liked';
    throw new Error('unlike_post: found the action bar but neither a Like nor an Unlike icon');
  }
  await unlikeIcon.filter({ visible: true }).first().click();
  await pause(1200, 2500);
  await assertNotBlocked(p);
  if (!(await visible(bar.locator('svg[aria-label="Like"]'), 5000))) {
    throw new Error('unlike_post: the icon did not change back to Like; it may or may not have gone through, so it was not retried');
  }
  return undefined;
}

// ---------- undo repost ----------

// Two Repost icons mean reposted (avatar badge plus the action-bar icon, which is last); one means not.
export async function undoRepost(p: Page, url: string): Promise<string | undefined> {
  await openPost(p, 'undo_repost', url);
  const icons = p.locator('svg[aria-label="Repost"]');
  await visible(icons, 4000);
  await pause(1000, 2000);
  const n = await icons.count();
  if (n === 0) throw new NotSupported("undo_repost: Instagram's website shows no Repost icon for this post");
  if (n === 1) return 'was not reposted';
  await icons.last().click({ timeout: 5000 }).catch(() => { throw new Error('undo_repost: found the Repost icon but could not click it'); });
  for (let i = 0; i < 16; i++) {
    if ((await icons.count()) <= 1) {
      await assertNotBlocked(p);
      return undefined;
    }
    await pause(500, 500);
  }
  throw new Error('undo_repost: the badge did not disappear; it may or may not have gone through, so it was not retried');
}

// ---------- own post menu: delete and edit caption ----------

async function openOwnPostMenu(p: Page, op: string, url: string, verb: 'Delete' | 'Edit') {
  await openPost(p, op, url);
  await tap(op, 'the "More options" button on the post', p.locator('main svg[aria-label="More options"], svg[aria-label="More options"]'));
  await need(op, 'the post menu', p.getByRole('dialog'));
  const item = buttonNamed(p.getByRole('dialog'), verb);
  if (!(await visible(item, 4000))) {
    throw new Error(`${op}: the post menu has no ${verb} option, so this post is probably not the account's own; nothing was changed`);
  }
  return item;
}

export async function deletePost(p: Page, url: string) {
  const item = await openOwnPostMenu(p, 'delete_post', url, 'Delete');
  await item.filter({ visible: true }).first().click();
  await confirmIfAsked(p, 'Delete');
  await assertNotBlocked(p);
  // Verify: the post page is gone.
  await p.goto(postPage(url), { waitUntil: 'domcontentloaded' });
  await pause(2500, 4000);
  const gone = await visible(p.getByText(/isn.t available|page not found|may have been removed/i), 6000);
  const stillThere = await visible(p.locator('svg[aria-label="More options"]'), 1500);
  if (!gone || stillThere) throw new Error('delete_post: the post still seems to exist; it may or may not have been deleted, so it was not retried');
}

const editBox = (p: Page) => p.locator('[contenteditable="true"][aria-label="Add a caption..."], [contenteditable="true"][aria-label*="caption" i]');

export async function editCaption(p: Page, url: string, caption: string) {
  const item = await openOwnPostMenu(p, 'edit_caption', url, 'Edit');
  await item.filter({ visible: true }).first().click();
  await pause(1200, 2200);
  const box = await need('edit_caption', 'the caption box in the "Edit info" dialog', editBox(p));
  await box.click();
  // Clear completely: select all, delete, and check nothing is left.
  for (let i = 0; i < 3; i++) {
    await p.keyboard.press('ControlOrMeta+A');
    await p.keyboard.press('Backspace');
    await pause(300, 600);
    if (!(await box.innerText()).trim()) break;
    if (i === 2) throw new Error('edit_caption: could not clear the old caption; nothing was saved');
  }
  await typeLikeAPerson(p, caption, [20, 60]);
  await pause(800, 1800);
  await tap('edit_caption', 'the Done button', buttonNamed(p.getByRole('dialog'), 'Done'));
  await pause(2500, 4000);
  await assertNotBlocked(p);
  // Verify on a fresh load that the first line of the new caption is on the page.
  await p.goto(postPage(url), { waitUntil: 'domcontentloaded' });
  await pause(2500, 4000);
  const first = caption.split('\n').find((l) => l.trim())?.trim() ?? '';
  if (first && !(await visible(p.locator('main').getByText(first, { exact: false }), 8000))) {
    throw new Error('edit_caption: the new caption does not show on the post; it may or may not have saved, so it was not retried');
  }
}

// ---------- delete comment ----------

// Tags the owner's newest comment reading exactly `text`, returns how many matched. A comment has no list item or
// role: it is found from its own timestamp (a link to /c/<id>), up to the name link beside it, then to its text.
async function tagOwnComment(p: Page, owner: string, text: string): Promise<number> {
  return p.evaluate(
    ([who, t]) => {
      document.querySelectorAll('[data-sb-target]').forEach((e) => e.removeAttribute('data-sb-target'));
      const oneComment = (e: Element | null): e is HTMLElement => !!e && e.querySelectorAll('time').length === 1;
      const hits: { el: HTMLElement; when: number }[] = [];
      for (const time of Array.from(document.querySelectorAll<HTMLElement>('a[href*="/c/"] time'))) {
        let el: HTMLElement | null = time.parentElement;
        let author: string | undefined;
        while (oneComment(el) && !author) {
          author = Array.from(el.querySelectorAll('a')).map((a) => a.getAttribute('href')?.match(/^\/([^/]+)\/$/)?.[1]).find(Boolean);
          if (!author) el = el.parentElement;
        }
        if (author?.toLowerCase() !== who) continue;
        // Buttons ("Reply", "1 like") are not the comment's text.
        const says = (e: HTMLElement) =>
          Array.from(e.querySelectorAll<HTMLElement>('span, div')).some((x) => !x.closest('[role="button"], button, a') && x.innerText.trim() === t);
        for (let i = 0; i < 4 && oneComment(el) && !says(el); i++) el = el.parentElement;
        if (!oneComment(el) || !says(el)) continue;
        // Widen to the whole comment, so its options button is inside.
        for (let i = 0; i < 6 && oneComment(el.parentElement); i++) el = el.parentElement;
        hits.push({ el, when: Date.parse(time.getAttribute('datetime') ?? '') || 0 });
      }
      hits.sort((a, b) => b.when - a.when);
      hits[0]?.el.setAttribute('data-sb-target', '1');
      return hits.length;
    },
    [owner, text.trim()] as const,
  );
}

export async function deleteComment(p: Page, owner: string, url: string, text: string) {
  await openPost(p, 'delete_comment', url);
  const who = handleOf(owner);
  await visible(p.locator('a[href*="/c/"] time'), 5000);
  const before = await tagOwnComment(p, who, text);
  if (before === 0) throw new Error("delete_comment: could not find a comment by this account with exactly that text; nothing was changed");
  const row = p.locator('[data-sb-target="1"]').first();
  await row.hover();
  await pause(500, 1200);
  await tap('delete_comment', 'the "Comment Options" button on the comment', row.locator('svg[aria-label="Comment Options"]'));
  await need('delete_comment', 'the comment menu', p.getByRole('dialog'));
  const del = buttonNamed(p.getByRole('dialog'), 'Delete');
  if (!(await visible(del, 4000))) throw new Error('delete_comment: the comment menu has no Delete option; nothing was changed');
  await del.filter({ visible: true }).first().click();
  await confirmIfAsked(p, 'Delete');
  await assertNotBlocked(p);
  await p.reload({ waitUntil: 'domcontentloaded' });
  await need('delete_comment', 'the post after reloading', actionBar(p), 10_000);
  await pause(3000, 5000);
  const after = await tagOwnComment(p, who, text);
  if (after >= before) throw new Error('delete_comment: the comment still shows after deleting; it may or may not have gone, so it was not retried');
}

// ---------- delete story ----------

const storyRe = (owner: string) => new RegExp(`^/stories/${owner.replace(/[.]/g, '\\.')}/`, 'i');
const onOwnStory = (p: Page, owner: string) => storyRe(owner).test(new URL(p.url()).pathname);
// Which story is open, told by its posting time. The address is no use: it can lack the story's id or lag behind.
const storyTime = async (p: Page) => (await p.locator('time[datetime]').first().getAttribute('datetime', { timeout: 3000 }).catch(() => null)) ?? '';

// A story plays for about 5 seconds and the viewer then moves on or closes, so it is paused at once and every step
// after that works on a story that stays put.
async function hold(p: Page) {
  const pauseButton = p.locator('svg[aria-label="Pause"]');
  if (await visible(pauseButton, 2000)) await pauseButton.filter({ visible: true }).first().click({ timeout: 2000 }).catch(() => {});
}

// True when the viewer shows one of the owner's stories, false when Instagram leaves the stories page (there are
// none). Still on the stories page without a viewer means it did not load, which is not the same as none.
async function openOwnStories(p: Page, owner: string): Promise<boolean> {
  await p.goto(`${IG}/stories/${owner}/`, { waitUntil: 'domcontentloaded' });
  const view = buttonNamed(p, 'View story');
  const menu = p.locator('svg[aria-label="Menu"]');
  await visible(view.or(menu), 8000);
  if (await visible(view, 300)) await view.filter({ visible: true }).first().click({ timeout: 5000 }).catch(() => {});
  if (await visible(menu, 5000)) await hold(p);
  await assertNotBlocked(p);
  await pause(800, 1800);
  if (!onOwnStory(p, owner)) return false;
  if (await visible(menu, 3000)) return true;
  throw new Error('delete_story: the story viewer did not open, so it is not known whether stories remain');
}

// Opens the owner's newest story, pressing Next until there is no next one. False when there are none.
async function openLatestStory(p: Page, owner: string): Promise<boolean> {
  if (!(await openOwnStories(p, owner))) return false;
  for (let i = 0; i < 100; i++) {
    const here = await storyTime(p);
    const next = p.locator('svg[aria-label="Next"]').filter({ visible: true }).first();
    if (!(await visible(next, 1000))) break;
    await next.click({ timeout: 3000 }).catch(() => {});
    await hold(p);
    await pause(600, 1200);
    if (!onOwnStory(p, owner)) {
      // ran past the last story: step back onto it
      await p.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
      await hold(p);
      break;
    }
    if ((await storyTime(p)) === here) throw new Error('delete_story: could not step to the next story, so the newest was not found');
  }
  return true;
}

// Whether the owner's newest story was posted at or after `since` (a minute of clock difference allowed).
export async function hasStorySince(p: Page, owner: string, since: number): Promise<boolean> {
  try {
    return (await openLatestStory(p, handleOf(owner))) && Date.parse(await storyTime(p)) >= since - 60_000;
  } catch (e) {
    if (e instanceof Blocked) throw e;
    return false;
  }
}

async function deleteCurrentStory(p: Page, owner: string): Promise<string> {
  const id = await storyTime(p);
  if (!onOwnStory(p, owner) || !id) throw new Error("delete_story: the viewer is not on this account's own story; this story was not deleted");
  await tap('delete_story', 'the story "Menu" button', p.locator('svg[aria-label="Menu"]'));
  const del = buttonNamed(p.getByRole('dialog'), 'Delete');
  if (!(await visible(del, 6000))) throw new Error('delete_story: the story menu has no Delete option; this story was not deleted');
  if (!onOwnStory(p, owner) || (await storyTime(p)) !== id) throw new Error('delete_story: the viewer moved to another story; this story was not deleted');
  await del.filter({ visible: true }).first().click({ timeout: 5000 });
  await confirmIfAsked(p, 'Delete');
  await assertNotBlocked(p);
  return id;
}

// Newest first, checking after each delete that the newest story is no longer the deleted one.
export async function deleteStory(p: Page, owner: string, which: 'latest' | 'all'): Promise<number> {
  const who = handleOf(owner);
  // A story posted moments ago can take a little while to show, so look again before saying there is none.
  let any = await openLatestStory(p, who);
  for (let i = 0; i < 3 && !any; i++) {
    await pause(6000, 9000);
    any = await openLatestStory(p, who);
  }
  if (!any && which === 'latest') throw new Error('delete_story: this account has no story to delete');
  let deleted = 0;
  while (any) {
    const id = await deleteCurrentStory(p, who);
    // Instagram can keep showing a deleted story for a while, so look again (without deleting) before calling it a
    // failure.
    const stillThere = async () => {
      any = await openLatestStory(p, who);
      return any && (await storyTime(p)) === id;
    };
    let still = await stillThere();
    for (let i = 0; i < 5 && still; i++) {
      await pause(6000, 9000);
      still = await stillThere();
    }
    if (still) throw new Error(`delete_story: a story still shows after deleting it, so it was not retried (${deleted} deleted before it)`);
    deleted++;
    if (which === 'latest') break;
  }
  return deleted;
}

// ---------- threads by username, unsend ----------

// Inbox rows show a display name, not the username. Inside a thread the header link carries the username.
export async function threadUsername(p: Page): Promise<string | undefined> {
  const link = p.locator('a[aria-label^="Open the profile page of" i]').first();
  if (!(await visible(link, 6000))) return undefined;
  const label = (await link.getAttribute('aria-label')) ?? '';
  const m = label.match(/Open the profile page of\s+(\S+)/i);
  const fromHref = ((await link.getAttribute('href')) ?? '').match(/^\/([A-Za-z0-9._]+)\/?$/)?.[1];
  return (m?.[1] ?? fromHref)?.toLowerCase();
}

interface LoadedThread {
  title: string;
  snippet: string;
  username: string;
  path: string;
}

// The one-to-one conversations in an answer the page loads for its own list. Group chats have no single username.
function loadedThreads(node: unknown, out: LoadedThread[] = []): LoadedThread[] {
  if (!node || typeof node !== 'object') return out;
  const t = (node as { as_ig_direct_thread?: Record<string, any> }).as_ig_direct_thread;
  if (t?.thread_title && t.thread_key && !t.is_group && t.users?.length === 1 && t.users[0].username) {
    out.push({
      title: String(t.thread_title),
      snippet: String(t.slide_messages?.edges?.[0]?.node?.igd_snippet ?? ''),
      username: String(t.users[0].username).toLowerCase(),
      path: `/direct/t/${t.thread_key}/`,
    });
  }
  for (const v of Object.values(node)) loadedThreads(v, out);
  return out;
}

const squash = (t: string) => t.replace(/\s+/g, ' ').trim();

// Two people can share a display name; then the preview decides, and if that does not either, no username is given.
function whoIs(name: string, preview: string, known: LoadedThread[]): string | undefined {
  const only = (l: LoadedThread[]) => (new Set(l.map((k) => k.username)).size === 1 ? l[0].username : undefined);
  const named = known.filter((k) => squash(k.title) === squash(name));
  return only(named) ?? only(named.filter((k) => squash(k.snippet) === squash(preview)));
}

const FOLDERS = { inbox: '/direct/inbox/', requests: '/direct/requests/', hidden_requests: '/direct/requests/hidden/' };

// A conversation row is a wide button with a picture; the notes above the list are tall, the header has no picture.
// Rows show only the display name, so usernames come from the data the page loads to draw them. No row is opened.
export async function inboxRows(p: Page, folder: Folder, cache: Map<string, string>): Promise<Thread[]> {
  const known: LoadedThread[] = [];
  const reading: Promise<void>[] = [];
  const onResponse = (r: Response) => {
    if (!new URL(r.url()).pathname.includes('/graphql')) return;
    reading.push(
      r.text().then(
        (body) => {
          for (const line of body.includes('as_ig_direct_thread') ? body.split('\n') : []) {
            try {
              loadedThreads(JSON.parse(line), known);
            } catch {
              // not a JSON line
            }
          }
        },
        () => {},
      ),
    );
  };
  p.on('response', onResponse);
  try {
    await p.goto(`${IG}${FOLDERS[folder]}`, { waitUntil: 'domcontentloaded' });
    await pause(2500, 4000);
    await assertNotBlocked(p);
    const list = await need('read_inbox', 'the conversation list', p.locator('[aria-label="Thread list"]'));
    await visible(list.locator('[role="button"]').filter({ has: p.locator('img') }), 5000);
    await pause(1000, 2000);
    // Instagram sends you back to the inbox when a folder is not there; never report that as the folder.
    if (new URL(p.url()).pathname !== FOLDERS[folder]) throw new Error('read_inbox: Instagram did not open that folder');
    const rows = await list.evaluate((el) => {
      const out: { name: string; preview: string; unread: boolean }[] = [];
      for (const b of Array.from(el.querySelectorAll<HTMLElement>('[role="button"]'))) {
        const r = b.getBoundingClientRect();
        if (!b.querySelector('img') || r.width < r.height * 2) continue;
        const lines = b.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
        if (lines.length < 2) continue;
        const unread =
          lines.some((l) => /^unread$/i.test(l)) ||
          Array.from(b.querySelectorAll<HTMLElement>('span')).some((s) => s.innerText.trim() && Number(getComputedStyle(s).fontWeight) >= 600);
        const [name, preview] = lines.filter((l) => !/^unread$/i.test(l));
        out.push({ name, preview, unread });
      }
      return out;
    });
    await Promise.all(reading);
    for (const k of known) cache.set(k.username, k.path);
    return rows.map((r) => {
      const username = whoIs(r.name, r.preview, known);
      return { name: r.name, ...(username ? { username } : {}), preview: r.preview, unread: r.unread };
    });
  } finally {
    p.off('response', onResponse);
  }
}

// Opens the thread with `username`: the cached thread first, then New message search by exact username. Either way
// the header must name that username.
export async function openThread(p: Page, op: string, username: string, cache: Map<string, string>) {
  const want = handleOf(username);
  const verify = async (href: string) => {
    await p.goto(new URL(href, IG).toString(), { waitUntil: 'domcontentloaded' });
    await pause(2000, 3500);
    await assertNotBlocked(p);
    const u = await threadUsername(p);
    if (u) cache.set(u, href);
    return u === want;
  };
  const cached = cache.get(want);
  if (cached && (await verify(cached))) return;
  // Search by exact username rather than opening inbox rows: opening a row marks a stranger's messages as seen.
  await p.goto(`${IG}/direct/inbox/`, { waitUntil: 'domcontentloaded' });
  await pause(2500, 5000);
  await assertNotBlocked(p);
  await tap(op, 'the "New message" button', p.locator('svg[aria-label="New message"]'));
  const dialog = p.getByRole('dialog');
  await dialog.locator('input[name="queryBox"]').click();
  await pause(400, 900);
  await typeLikeAPerson(p, want);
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
    want,
  );
  if (idx < 0) throw new Error(`${op}: no exact search result for that username`);
  await boxes.nth(idx).click({ force: true });
  await pause(600, 1400);
  await dialog.getByRole('button', { name: /^chat$/i }).click();
  await pause(3000, 5000);
  await assertNotBlocked(p);
  const opened = await threadUsername(p);
  if (opened !== want) throw new Error(`${op}: the conversation that opened is not with that username; nothing was done`);
  cache.set(want, new URL(p.url()).pathname);
}

const MESSAGES = '[role="article"][aria-roledescription="message"]';

// Every message in the open thread, oldest first. The owner's hug the right edge of the message pane, which is
// narrower than the page (the conversation list is beside it). The newest own message reading exactly `tagText`
// is tagged for a later click.
export interface PageMessage {
  from: 'me' | 'them';
  text: string;
  media: { kind: 'image' | 'video' | 'post' | 'other'; src?: string; link?: string }[];
}
export async function readMessages(p: Page, tagText?: string): Promise<PageMessage[]> {
  await visible(p.locator(MESSAGES), 8000);
  await pause(800, 1500);
  return p.evaluate(
    ([sel, t]) => {
      document.querySelectorAll('[data-sb-target]').forEach((e) => e.removeAttribute('data-sb-target'));
      let hit: HTMLElement | undefined;
      const out: PageMessage[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel as string))) {
        const text = el.innerText.trim();
        const media: PageMessage['media'] = [];
        const links = Array.from(el.querySelectorAll<HTMLAnchorElement>('a[href*="/p/"], a[href*="/reel/"]'), (a) => a.href.split('?')[0]);
        for (const link of new Set(links)) media.push({ kind: 'post', link });
        for (const v of Array.from(el.querySelectorAll('video'))) media.push({ kind: 'video', src: v.currentSrc || v.src });
        // Emoji and profile pictures are small pictures too. A video's still is not a second picture.
        if (!media.some((m) => m.kind === 'video'))
          for (const i of Array.from(el.querySelectorAll('img')))
            if (i.getBoundingClientRect().width >= 64) media.push({ kind: 'image', src: i.currentSrc || i.src });
        if (!text && !media.length) media.push({ kind: 'other' });
        const pane = (el.closest('[role="group"]') ?? el.closest('main') ?? document.body).getBoundingClientRect();
        const r = el.getBoundingClientRect();
        const from = pane.right - r.right < r.left - pane.left ? 'me' : 'them';
        if (from === 'me' && text === t) hit = el;
        out.push({ from, text, media });
      }
      hit?.setAttribute('data-sb-target', '1');
      return out;
    },
    [MESSAGES, tagText],
  );
}

// Pictures come from Instagram's own file hosts, with the links the page itself uses. Only the newest few are fetched.
const FILE_HOST = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/;
const MAX_FILES = 10;
const MAX_BYTES = 19_000_000;
export async function withPictures(p: Page, messages: PageMessage[]): Promise<Message[]> {
  let left = MAX_FILES;
  const out: Message[] = [];
  for (const { media, ...m } of messages.slice().reverse()) {
    const items: ChatMedia[] = [];
    for (const { src, ...item } of media) {
      const url = src ? URL.parse(src) : null;
      const res =
        url?.protocol === 'https:' && FILE_HOST.test(url.hostname) && left-- > 0
          ? await p.context().request.get(url.href, { timeout: 30_000 }).catch(() => undefined)
          : undefined;
      const bytes = res?.ok() ? await res.body().catch(() => undefined) : undefined;
      const type = (res?.headers()['content-type'] ?? '').split(';')[0];
      items.push(bytes?.length && bytes.length <= MAX_BYTES && /^(image|video)\//.test(type) ? { ...item, data: { bytes, type } } : item);
    }
    out.unshift(items.length ? { ...m, media: items } : m);
  }
  return out;
}

export async function unsend(p: Page, owner: string, username: string, text: string, cache: Map<string, string>) {
  const want = text.trim();
  const count = (all: { from: string; text: string }[]) => all.filter((m) => m.from === 'me' && m.text === want).length;
  await openThread(p, 'unsend_dm', username, cache);
  const all = await readMessages(p, want);
  const before = count(all);
  if (before === 0) throw new Error('unsend_dm: could not find a message from this account with exactly that text in the thread; nothing was changed');
  await p.locator(TARGET).first().hover();
  await pause(500, 1200);
  // Every message keeps an invisible button outside its bubble, so take the one in the block that holds this
  // message and no other. It also names who wrote the message.
  const label = `See more options for message from ${handleOf(owner)}`;
  const found = await p.locator(TARGET).first().evaluate(
    (el, [sel, name]) => {
      for (let e = el.parentElement; e && e.querySelectorAll(sel).length === 1; e = e.parentElement) {
        const b = Array.from(e.querySelectorAll('div[aria-label]')).find((x) => x.getAttribute('aria-label') === name);
        if (b) {
          b.setAttribute('data-sb-button', '1');
          return true;
        }
      }
      return false;
    },
    [MESSAGES, label] as const,
  );
  if (!found) throw new Error("unsend_dm: could not find this message's own options button; nothing was changed");
  await tap('unsend_dm', 'the "See more options" button on the message', p.locator('[data-sb-button="1"]'));
  const item = buttonNamed(p, 'Unsend');
  if (!(await visible(item, 4000))) throw new Error('unsend_dm: the message menu has no Unsend option; nothing was changed');
  await item.filter({ visible: true }).first().click();
  await confirmIfAsked(p, 'Unsend');
  await assertNotBlocked(p);
  await p.reload({ waitUntil: 'domcontentloaded' }); // verify on a fresh load
  await need('unsend_dm', 'the thread after reloading', p.locator('a[aria-label^="Open the profile page of" i]'), 10_000);
  const left = await readMessages(p);
  if (all.length > 1 && left.length === 0) throw new Error('unsend_dm: the messages did not load after unsending, so it could not be checked; it was not retried');
  if (count(left) >= before) throw new Error('unsend_dm: the message still shows after unsending; it may or may not have gone, so it was not retried');
}

// ---------- message requests ----------

const ACCEPT = /^\s*accept\s*$/i;
export const isRequest = (p: Page, timeoutMs = 1500) => visible(buttonNamed(p.locator('main'), ACCEPT), timeoutMs);
const messageBox = (p: Page) => p.locator('div[role="textbox"][contenteditable="true"]');

export async function acceptRequest(p: Page, username: string, cache: Map<string, string>): Promise<string | undefined> {
  await openThread(p, 'accept_request', username, cache);
  if (!(await isRequest(p, 5000))) {
    if (await visible(messageBox(p), 3000)) return 'was not a waiting request; the chat is already open';
    throw new Error('accept_request: found neither an Accept button nor a message box; nothing was changed');
  }
  await tap('accept_request', 'the Accept button', buttonNamed(p.locator('main'), ACCEPT));
  await pause(1500, 2500);
  // Business accounts are asked which inbox tab the chat goes to.
  const primary = buttonNamed(p.getByRole('dialog'), 'Primary');
  if (await visible(primary, 2000)) await primary.filter({ visible: true }).first().click();
  await pause(1500, 3000);
  await assertNotBlocked(p);
  await p.reload({ waitUntil: 'domcontentloaded' });
  if (!(await visible(messageBox(p), 10_000)) || (await isRequest(p))) {
    throw new Error('accept_request: the chat still looks like a request; it may or may not have been accepted, so it was not retried');
  }
  return undefined;
}

export async function deleteRequest(p: Page, username: string, cache: Map<string, string>) {
  const who = handleOf(username);
  await openThread(p, 'delete_request', who, cache);
  if (!(await isRequest(p, 5000))) throw new Error('delete_request: this conversation is not a waiting request; nothing was changed');
  await tap('delete_request', 'the Delete button', buttonNamed(p.locator('main'), 'Delete'));
  await confirmIfAsked(p, 'Delete');
  await assertNotBlocked(p);
  for (const folder of ['requests', 'hidden_requests'] as const) {
    if ((await inboxRows(p, folder, cache)).some((r) => r.username === who)) {
      throw new Error('delete_request: the request still shows; it may or may not have been deleted, so it was not retried');
    }
  }
  cache.delete(who);
}
