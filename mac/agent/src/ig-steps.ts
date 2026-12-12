// The Instagram website steps for comment, post, reel, story and repost. Each step is a small named
// function with a message saying which step failed. Selectors are best guesses from the desktop and
// mobile sites and will be tuned in a live session; keep them all in this file.
// Never logs or puts captions or comment text into an error.
import type { Locator, Page } from 'playwright-core';
import { Blocked, NeedsLogin, NotSupported, WrongAccount } from './driver.ts';
import { buttonNamed, need, pause, tap, timing, typeLikeAPerson, visible } from './human.ts';
import { blockSignal, loginSignal } from './signals.ts';

export const IG = 'https://www.instagram.com';

export async function assertNotBlocked(p: Page) {
  if (loginSignal(p.url())) throw new NeedsLogin('Instagram is asking to sign in');
  const text = await p.locator('body').innerText().catch(() => '');
  const signal = blockSignal(p.url(), text);
  if (signal) throw new Blocked(signal);
}

// ---------- identity ----------

// The signed-in user is the avatar link in the navigation, outside `main`. "Suggested for you" avatars look exactly
// the same but sit inside `main`, and may load first. Checked live 2026-12-11.
export async function signedInUsername(p: Page, timeoutMs = timing.scale === 0 ? 1500 : 15_000): Promise<string | undefined> {
  try {
    const handle = await p.waitForFunction(() => {
      for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="/"]'))) {
        const m = (a.getAttribute('href') ?? '').match(/^\/([A-Za-z0-9._]+)\/$/);
        const img = a.querySelector('img[alt$="\'s profile picture"]');
        if (m && img && !a.innerText.trim() && !a.closest('main, [role="main"]')) return m[1];
      }
      return null;
    }, undefined, { timeout: timeoutMs });
    return String(await handle.jsonValue()).toLowerCase();
  } catch {
    return undefined;
  }
}

// Fails unless the browser is signed in as `owner`. Nothing is done on the wrong account.
export async function verifyIdentity(p: Page, owner: string): Promise<void> {
  const expected = owner.trim().replace(/^@/, '').toLowerCase();
  if (!expected) throw new Error('identity: the job has no username to check the signed-in account against');
  if (!/instagram\.com\/?$/.test(p.url().split(/[?#]/)[0])) {
    await p.goto(`${IG}/`, { waitUntil: 'domcontentloaded' });
    await pause(2500, 4000);
  }
  await assertNotBlocked(p);
  const actual = await signedInUsername(p);
  if (!actual) throw new Error('identity: could not find the signed-in avatar, so the account was not verified and nothing was done');
  if (actual !== expected) throw new WrongAccount(`signed in as @${actual}, expected @${expected}`);
}

// ---------- comment ----------

const commentBox = (p: Page) => p.locator('textarea[aria-label^="Add a comment" i], textarea[placeholder^="Add a comment" i]');

// A /reel/ link turns into the endless Reels feed, where other people's reels sit below this one. The /p/ form of the
// same link always shows this one post alone.
export const postPage = (url: string) => url.replace(/\/reels?\//, '/p/');

export async function openPost(p: Page, op: string, url: string) {
  const page = postPage(url);
  await p.goto(page, { waitUntil: 'domcontentloaded' });
  await pause(3000, 6000);
  await assertNotBlocked(p);
  if (!(await visible(p.locator('main, [role="main"]'), 8000))) throw new Error(`${op}: the post page did not load`);
  const code = new URL(page).pathname.split('/').filter(Boolean).at(-1) ?? '';
  const path = new URL(p.url()).pathname;
  if (!path.includes(`/p/${code}`)) throw new Error(`${op}: Instagram opened a different page than that post; nothing was done`);
}

export async function typeComment(p: Page, text: string) {
  const box = await need('comment', 'the "Add a comment…" box', commentBox(p));
  await box.click();
  await pause(600, 1500);
  await typeLikeAPerson(p, text);
  await pause(800, 2000);
  return box;
}

export async function submitComment(p: Page, box: Locator) {
  const form = box.locator('xpath=ancestor::form[1]');
  const postButton = buttonNamed(form, 'Post');
  if (await visible(postButton, 3000)) await postButton.filter({ visible: true }).first().click();
  else await p.keyboard.press('Enter'); // no Post button found: Instagram's desktop box also posts on Enter
  await pause(3000, 5000);
  await assertNotBlocked(p);
  if ((await box.inputValue().catch(() => '')).trim()) throw new Error('comment: text is still in the box; the comment may not have posted');
}

// ---------- post and reel ----------

const SHARED = /your (post|reel) has been shared|(post|reel) shared|your reel was shared/i;

export const firstGridHref = async (p: Page, owner: string): Promise<string | undefined> => {
  try {
    await p.goto(`${IG}/${owner}/`, { waitUntil: 'domcontentloaded' });
    await pause(2500, 4000);
    await assertNotBlocked(p);
    const link = p.locator('main a[href*="/p/"], main a[href*="/reel/"]').first();
    if (!(await visible(link, 6000))) return undefined;
    const href = await link.getAttribute('href');
    return href ? new URL(href, IG).toString() : undefined;
  } catch (e) {
    if (e instanceof Blocked || e instanceof NeedsLogin) throw e;
    return undefined;
  }
};

export async function openCreate(p: Page, op: 'post' | 'reel') {
  await p.goto(`${IG}/`, { waitUntil: 'domcontentloaded' });
  await pause(2500, 4500);
  await assertNotBlocked(p);
  // Checked live 2026-12-11: the left-menu create icon is labelled "Post" and opens "Create new post" directly.
  await tap(
    op,
    'the create ("Post") button in the left menu',
    p.locator('svg[aria-label="Post"], svg[aria-label="New post"], svg[aria-label="Create"]'),
  );
  await pause(800, 1600);
  if (await visible(p.getByRole('dialog').getByText(/create new (post|reel)/i), 3000)) return;
  // Other layouts show a small menu (Post, Reel, Live video) first.
  const wanted = op === 'reel' ? /^reel$/i : /^post$/i;
  const item = buttonNamed(p, wanted);
  if (await visible(item, 2500)) await item.filter({ visible: true }).first().click();
  else if (op === 'reel') {
    const post = buttonNamed(p, /^post$/i);
    if (await visible(post, 1500)) await post.filter({ visible: true }).first().click();
  }
  await need(op, 'the create dialog', p.getByRole('dialog'));
}

export async function chooseFiles(p: Page, op: string, paths: string[]) {
  const input = p.getByRole('dialog').locator('input[type="file"]').first();
  try {
    await input.waitFor({ state: 'attached', timeout: 10_000 });
  } catch {
    throw new Error(`${op}: could not find the file picker in the create dialog`);
  }
  await input.setInputFiles(paths);
  await pause(2500, 4500);
  // Videos may show a notice such as "Video posts are now shared as reels".
  const ok = buttonNamed(p.getByRole('dialog'), 'OK');
  if (await visible(ok, 2500)) await ok.filter({ visible: true }).first().click();
}

const captionBox = (p: Page) =>
  p.locator('[aria-label*="caption" i][contenteditable="true"], textarea[aria-label*="caption" i], [role="textbox"][aria-label*="caption" i]');
const shareButton = (p: Page) => buttonNamed(p.getByRole('dialog'), 'Share');

// Presses Next on the crop and edit screens until the details screen (caption and Share) shows.
export async function advanceToDetails(p: Page, op: string) {
  const stages = ['crop screen', 'edit screen', 'details screen'];
  for (const stage of stages) {
    if (await visible(shareButton(p), 2000)) return;
    await tap(op, `the Next button on the ${stage}`, buttonNamed(p.getByRole('dialog'), 'Next'), 15_000);
    await pause(2000, 4000);
  }
  if (!(await visible(shareButton(p), 5000))) throw new Error(`${op}: could not find the Share button after the edit screens`);
}

export async function writeCaption(p: Page, op: string, caption: string) {
  const box = await need(op, 'the caption box', captionBox(p));
  await box.click();
  await pause(500, 1200);
  await typeLikeAPerson(p, caption, [20, 60]);
  await pause(800, 2000);
}

// After pressing Share nothing may be retried: if no confirmation shows, the post may still have gone out.
export async function share(p: Page, op: string) {
  await tap(op, 'the Share button', shareButton(p));
  const done = await p.getByText(SHARED).first().waitFor({ state: 'visible', timeout: 180_000 }).then(() => true, () => false);
  await assertNotBlocked(p);
  if (!done) throw new Error(`${op}: no "shared" confirmation appeared; it may or may not have gone out, so it was not retried`);
  await pause(1500, 3000);
}

// ---------- repost ----------

// Checked live 2026-12-11: an unreposted post has ONE svg[aria-label="Repost"] (the action-bar icon) and one click
// reposts at once, no dialog. A reposted post shows TWO (an avatar badge over the media, plus the action-bar icon
// last), also after a fresh load, and clicking the action-bar icon again UNDOES the repost. So the icons are
// counted first and the icon is never clicked twice.
export async function repost(p: Page, url: string): Promise<string | undefined> {
  await openPost(p, 'repost', url);
  const icons = p.locator('svg[aria-label="Repost"]');
  await visible(icons, 4000);
  await pause(1000, 2000); // let the badge render before counting
  const before = await icons.count();
  if (before === 0) {
    throw new NotSupported("repost: Instagram's website shows no Repost button for this post (reposting may only exist in the app)");
  }
  if (before >= 2) return 'already reposted';
  try {
    await icons.last().click({ timeout: 5000 });
  } catch {
    throw new Error('repost: found the Repost icon but could not click it');
  }
  for (let i = 0; i < 16; i++) {
    if ((await icons.count()) >= 2) {
      await assertNotBlocked(p);
      return undefined;
    }
    await pause(500, 500);
  }
  await assertNotBlocked(p);
  throw new Error('repost: could not confirm the repost (the badge did not appear); it may or may not have gone out, so it was not retried');
}

// ---------- story (mobile web) ----------

export async function dismissPrompts(p: Page) {
  // "OK" closes notices such as "The messaging tab has a new look", which cover the story bubble.
  for (const name of [/^ok$/i, /^not now$/i, /^cancel$/i, /^close$/i]) {
    const b = buttonNamed(p, name);
    if (await visible(b, 800)) await b.filter({ visible: true }).first().click().catch(() => {});
  }
}

// `isUp` looks at the account's stories; it is asked only when the editor hangs.
export async function storyUpload(p: Page, file: string, isUp: (since: number) => Promise<boolean>) {
  await p.goto(`${IG}/`, { waitUntil: 'domcontentloaded' });
  await pause(3000, 5000);
  await assertNotBlocked(p);
  await dismissPrompts(p);
  // Checked live 2026-12-11: header + → "Story" opens a JPEG file picker, then /create/story/ with "Add to your
  // story"; Instagram then returns to the home page. The "Your story" bubble is not used: once a story exists it
  // opens the viewer instead. The "Post" item in the same menu would publish a feed post, so only "Story" is tapped.
  await tap('story', 'the create (+) button', p.locator('svg[aria-label="Create"], svg[aria-label="New post"]'));
  await pause(800, 1600);
  const item = p.getByText('Story', { exact: true });
  if (!(await visible(item, 5000))) throw new NotSupported('story: the create menu shows no "Story" option');
  const [chooser] = await Promise.all([
    p.waitForEvent('filechooser', { timeout: 10_000 }).catch(() => null),
    item.filter({ visible: true }).first().click(),
  ]);
  if (!chooser) throw new Error('story: choosing "Story" did not open a file picker');
  await chooser.setFiles(file);
  await pause(3000, 5000);
  const since = Date.now();
  await tap('story', 'the "Add to your story" button', buttonNamed(p, /^(add to (your )?story|share( to (your )?story)?)$/i), 20_000);
  const left = await p.waitForURL((u) => !u.pathname.startsWith('/create/'), { timeout: 45_000 }).then(() => true, () => false);
  await assertNotBlocked(p);
  // Instagram sometimes stays on "Uploading..." although the story is up (seen live on the first one after a start).
  if (!left && !(await isUp(since))) throw new Error('story: still on the story editor after adding; it may or may not have gone out, so it was not retried');
}
