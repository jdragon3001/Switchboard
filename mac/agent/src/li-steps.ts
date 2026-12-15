// The LinkedIn website steps. Each is a small named function whose error says which step failed. Page structure was
// read live on 2026-12-13; every anchor is an address, an ARIA label or an id, because the class names are scrambled
// (the messaging page is the exception: it keeps its msg- classes). The labels are the English ones.
// Nothing that may have gone out is ever retried. Never puts message, note, post or comment text into an error.
import type { Locator, Page, Response } from 'playwright-core';
import { existsSync } from 'node:fs';
import { Blocked, NeedsLogin, NotSupported, WrongAccount, type Invite, type Message, type Person, type Thread } from './driver.ts';
import { need, pause, tap, timing, typeLikeAPerson, visible } from './human.ts';

export const LI = 'https://www.linkedin.com';
const TARGET = '[data-sb-target="1"]';
const EDITOR = '[role="textbox"][contenteditable="true"]';

const flat = (t: string) => t.replace(/\s+/g, ' ').trim();
/** The id LinkedIn gives a person, usable in place of a username. Its case matters. */
const isId = (u: string) => /^ACo[\w-]{20,}$/.test(u);
const unsure = 'it may or may not have gone out, so it was not retried';

// ---------- where we are ----------

const LOGIN = /^\/(login|uas\/login|authwall|signup|checkpoint\/lg)/;
const CHECK = /^\/(checkpoint|challenge|uas\/consumer-email-challenge)|\/login-restriction/;
/** The browser sits on a sign-in page or a check the owner has to finish. */
export const signingIn = (url: string) => {
  const path = new URL(url).pathname;
  return LOGIN.test(path) || CHECK.test(path);
};

const LIMIT = /weekly invitation limit|invitation limit|too many requests|unusual activity|temporarily (restricted|limited)|account is restricted/i;

export async function assertNotBlocked(p: Page) {
  const path = new URL(p.url()).pathname;
  if (LOGIN.test(path)) throw new NeedsLogin('LinkedIn is asking to sign in');
  if (CHECK.test(path)) throw new Blocked('LinkedIn wants to check it is you');
  // Only LinkedIn's own notices are read: a post, a chat or a half-written text may hold the same words.
  const notice = await p.evaluate(() => {
    const own = (e: Element) => !e.querySelector('[contenteditable="true"], textarea');
    const boxes = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open], [role="alertdialog"], [role="alert"]')).filter(own);
    const whole = document.querySelector('main') ? [] : [document.body];
    return [...boxes, ...whole].map((e) => e.innerText).join('\n');
  }).catch(() => '');
  const hit = notice.match(LIMIT);
  if (hit) throw new Blocked(`LinkedIn says "${hit[0]}"`);
}

async function open(p: Page, url: string) {
  await p.goto(url, { waitUntil: 'domcontentloaded' });
  await pause(2500, 5000);
  await assertNotBlocked(p);
}

/** Asks the page until it gives an answer, or gives up with undefined. */
async function until<T>(ask: () => Promise<T | undefined | false | null>, ms: number): Promise<T | undefined> {
  const end = Date.now() + (timing.scale === 0 ? Math.min(ms, 1500) : ms);
  for (;;) {
    const got = await ask().catch(() => undefined);
    if (got) return got;
    if (Date.now() > end) return undefined;
    await new Promise((r) => setTimeout(r, 250));
  }
}

const usernameIn = (url: string) => {
  const m = new URL(url, LI).pathname.match(/^\/in\/([^/]+)/);
  if (!m) return undefined;
  const name = decodeURIComponent(m[1]);
  return isId(name) ? name : name.toLowerCase();
};
const profileUrl = (username: string) => `${LI}/in/${encodeURIComponent(username)}/`;

// ---------- identity ----------

/** /in/me/ leads to the profile of whoever is signed in. */
export async function signedInUsername(p: Page): Promise<string | undefined> {
  await p.goto(`${LI}/in/me/`, { waitUntil: 'domcontentloaded' });
  return until(async () => {
    if (signingIn(p.url())) return undefined;
    const name = usernameIn(p.url());
    return name && name !== 'me' && !isId(name) ? name : undefined;
  }, 15_000);
}

export async function verifyIdentity(p: Page, owner: string): Promise<void> {
  const expected = owner.trim().toLowerCase();
  if (!expected) throw new Error('identity: the job has no username to check the signed-in account against');
  const actual = await signedInUsername(p);
  await assertNotBlocked(p);
  if (!actual) throw new Error('identity: could not tell who is signed in, so nothing was done');
  if (actual !== expected) throw new WrongAccount(`signed in as in/${actual}, expected in/${expected}`);
}

// ---------- people ----------

const DEGREE = /^[•·]?\s*(1st|2nd|3rd\+?|You)\b/;

export async function findPeople(p: Page, query: string, limit: number): Promise<Person[]> {
  await open(p, `${LI}/search/results/people/?keywords=${encodeURIComponent(query)}`);
  const cards = p.locator('main a[href*="/in/"]');
  if (!(await visible(cards, 12_000))) {
    if (await visible(p.getByText(/no results found/i), 1000)) return [];
    throw new Error('find_people: the search results did not load');
  }
  await pause(800, 1500);
  const found = await cards.evaluateAll((as) => as.map((a) => ({ href: (a as HTMLAnchorElement).href, text: (a as HTMLElement).innerText })));
  const people = new Map<string, Person>();
  for (const { href, text } of found) {
    const lines = text.split('\n').map(flat).filter(Boolean);
    const username = usernameIn(href);
    // "Jane Doe", "• 2nd", headline, place; or the first two on one line.
    const [, name = '', sameLine] = lines[0]?.match(/^(.*?)(?:\s*[•·]\s*(1st|2nd|3rd\+?|You))?$/) ?? [];
    const at = sameLine ? 0 : lines.findIndex((l) => DEGREE.test(l));
    if (!username || !name || at < 0 || people.has(username)) continue;
    const about = lines.slice(at + 1).filter((l) => !/^(message|connect|follow|pending|following)$/i.test(l));
    people.set(username, {
      name,
      username,
      degree: sameLine ?? lines[at].match(DEGREE)?.[1] ?? '',
      headline: about[0] ?? '',
      place: about[1] ?? '',
    });
  }
  return [...people.values()].slice(0, limit);
}

/** Opens a profile and returns its current username. `moved` accepts the new name of someone who changed theirs. */
async function openProfile(p: Page, op: string, username: string, moved = false): Promise<string> {
  await open(p, profileUrl(username));
  const name = await until(async () => {
    const now = usernameIn(p.url());
    return now && !isId(now) && now;
  }, 10_000);
  if (!name || /^\/404/.test(new URL(p.url()).pathname)) throw new Error(`${op}: LinkedIn has no profile by that name; nothing was done`);
  if (!moved && !isId(username) && name !== username.toLowerCase()) throw new Error(`${op}: LinkedIn opened a different profile; nothing was done`);
  return name;
}

// ---------- inbox ----------

/** Finds names and ids of people in LinkedIn's messaging data, wherever it nests them. */
export function peopleIn(data: unknown, out = new Map<string, Set<string>>()): Map<string, Set<string>> {
  if (Array.isArray(data)) for (const x of data) peopleIn(x, out);
  else if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    const member = (o.participantType as { member?: Record<string, { text?: string }> } | undefined)?.member;
    const id = /^urn:li:fsd_profile:([\w-]+)$/.exec(String(o.hostIdentityUrn ?? ''))?.[1];
    if (member && id) {
      const name = flat(`${member.firstName?.text ?? ''} ${member.lastName?.text ?? ''}`).toLowerCase();
      out.set(name, (out.get(name) ?? new Set()).add(id));
    }
    for (const v of Object.values(o)) peopleIn(v, out);
  }
  return out;
}

export async function readInbox(p: Page, limit: number): Promise<Thread[]> {
  const people = new Map<string, Set<string>>();
  const reading: Promise<unknown>[] = [];
  const listen = (r: Response) => {
    if (/\/voyagerMessaging/i.test(r.url())) reading.push(r.json().then((j) => peopleIn(j, people), () => {}));
  };
  p.on('response', listen);
  try {
    // /messaging/ would open the newest chat and mark it read; the new-message page shows the same list.
    await open(p, `${LI}/messaging/compose/`);
    const rows = p.locator('main li:has(label[aria-label])');
    if (!(await visible(p.locator('main li h3'), 15_000))) {
      if (await visible(p.getByText(/no messages yet/i), 1000)) return [];
      throw new Error('read_inbox: the conversation list did not load');
    }
    for (let i = 0, n = 0; i < 8 && (n = await rows.count()) < limit; i++) {
      await rows.last().scrollIntoViewIfNeeded().catch(() => { /* the count below ends the loop when nothing more came */ });
      await pause(1200, 2200);
      if ((await rows.count()) === n) break;
    }
    const list = await rows.evaluateAll((lis) =>
      lis.map((li) => ({
        name: li.querySelector('h3')?.innerText ?? '',
        preview: li.querySelector<HTMLElement>('p[class*="message-snippet"]')?.innerText ?? '',
        when: li.querySelector('time')?.innerText ?? '',
        unread: !!li.querySelector('[class*="--unread"], [class*="unread-count"]'),
      })),
    );
    await Promise.race([Promise.all(reading), new Promise((r) => setTimeout(r, 5000))]);
    return list.slice(0, limit).map((r) => {
      const name = flat(r.name);
      const ids = people.get(name.toLowerCase());
      // Two people with one name cannot be told apart here, so neither gets a username.
      return { name, ...(ids?.size === 1 ? { username: [...ids][0] } : {}), preview: flat(r.preview), when: flat(r.when), unread: r.unread };
    });
  } finally {
    p.off('response', listen);
  }
}

// ---------- one chat ----------

const composer = (p: Page) => p.locator('main .msg-form__contenteditable[contenteditable="true"]');

/** The Message link on the profile's own card. Other people's cards on the page have one too. */
async function messageLink(p: Page, op: string): Promise<string> {
  const links = await until(async () => {
    const found = await p.evaluate(() => {
      const link = 'a[href*="/messaging/compose/"]';
      const main = document.querySelector('main');
      const wraps = (s: Element) => Array.from(s.querySelectorAll('section')).some((i) => i.querySelector(`h1, h2, h3, ${link}`));
      const card = Array.from(main?.querySelectorAll('section') ?? []).find((s) => s.offsetHeight > 0 && !s.closest('aside') && !wraps(s) && s.querySelector('h1, h2'));
      return Array.from(card?.querySelectorAll<HTMLAnchorElement>(link) ?? []).filter((a) => a.offsetHeight > 0).map((a) => a.href);
    });
    return found.length > 0 && [...new Set(found)];
  }, 10_000);
  if (!links) throw new NotSupported(`${op}: this profile offers no Message button, so you are probably not connected; nothing was done`);
  if (links.length > 1) throw new Error(`${op}: could not tell which Message button is this person's; nothing was done`);
  return links[0];
}

/** Opens the chat with one person, and fails unless the page says it is theirs. */
export async function openChat(p: Page, op: string, username: string) {
  let id = username;
  let link = `${LI}/messaging/compose/?recipient=${username}`;
  if (!isId(username)) {
    await openProfile(p, op, username);
    link = await messageLink(p, op);
    const u = new URL(link);
    id = (u.searchParams.get('recipient') ?? u.searchParams.get('profileUrn') ?? '').replace('urn:li:fsd_profile:', '');
    if (u.hostname !== 'www.linkedin.com' || u.pathname !== '/messaging/compose/' || !isId(id)) {
      throw new NotSupported(`${op}: LinkedIn does not offer a normal message to this person; nothing was done`);
    }
    await pause(800, 2000);
  }
  await open(p, link);
  if (!(await visible(composer(p), 15_000))) throw new NotSupported(`${op}: LinkedIn opened no chat with this person; you may not be connected. Nothing was done`);
  // An open chat links to the person; a new one has only the address.
  const theirs = await until(async () => {
    const head = await p.locator('main a.msg-thread__link-to-profile').evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href));
    const named = head.map(usernameIn);
    return named.length ? named.every((n) => n === id || n === username) : new URL(p.url()).searchParams.get('recipient') === id;
  }, 10_000);
  if (!theirs) throw new Error(`${op}: could not confirm the open chat is with this person; nothing was done`);
}

/** The messages on screen, oldest first. */
async function bubbles(p: Page) {
  return p.locator('main .msg-s-event-listitem').evaluateAll((items) =>
    items.map((e) => ({
      from: e.classList.contains('msg-s-event-listitem--other') ? ('them' as const) : ('me' as const),
      text: e.querySelector<HTMLElement>('.msg-s-event-listitem__body')?.innerText ?? '',
      pictures: Array.from(e.querySelectorAll('img'))
        .filter((i) => !i.closest('a[href*="/in/"]') && !/profile-picture|emoji|reaction/.test(i.className) && i.naturalWidth > 60)
        .map((i) => i.src),
    })),
  );
}

export async function readThread(p: Page, username: string, limit: number): Promise<Message[]> {
  await openChat(p, 'read_thread', username);
  await visible(p.locator('main .msg-s-event-listitem'), 8000);
  await pause(1000, 2000);
  const all = (await bubbles(p)).slice(-limit);
  let left = 10;
  const out: Message[] = [];
  for (const b of all.reverse()) {
    const media: Message['media'] = [];
    for (const src of b.pictures) {
      const ours = /^https:\/\/([\w-]+\.)*(licdn|linkedin)\.com\//.test(src);
      const res = ours && left-- > 0 ? await p.request.get(src).catch(() => undefined) : undefined;
      const type = res?.headers()['content-type'] ?? '';
      media.push(res?.ok() && type.startsWith('image/') ? { kind: 'image', data: { bytes: await res.body(), type } } : { kind: 'image' });
    }
    if (!b.text.trim() && !media.length) media.push({ kind: 'other' });
    out.unshift({ from: b.from, text: b.text.trim(), ...(media.length ? { media } : {}) });
  }
  return out;
}

export async function sendDm(p: Page, username: string, text: string | undefined, file?: string): Promise<string | undefined> {
  if (file && !existsSync(file)) throw new Error('send_dm: the file is missing');
  await openChat(p, 'send_dm', username);
  if (await visible(p.locator('main form input[name="subject"], main form [placeholder^="Subject"]'), 1500)) {
    throw new NotSupported('send_dm: you are not connected, so LinkedIn would send this as paid InMail; nothing was sent. Invite them with a note instead');
  }
  const box = composer(p).first();
  if (flat(await box.innerText())) throw new Error('send_dm: the chat holds an unsent draft; nothing was sent. Send or clear it on LinkedIn first');
  const mine = async () => (await bubbles(p)).filter((b) => b.from === 'me' && (!text || flat(b.text) === flat(text))).length;
  await visible(p.locator('main .msg-s-event-listitem'), 4000);
  const before = await mine();
  if (file) {
    const inputs = p.locator('main .msg-form__attachment-upload-input');
    // The first takes pictures only, the second any file.
    await inputs.nth(/\.(mp4|mov|webm)$/.test(file) ? 1 : 0).setInputFiles(file).catch(() => {
      throw new Error('send_dm: LinkedIn did not take the file; nothing was sent');
    });
    await pause(2500, 4500);
  }
  if (text) {
    await box.click();
    await typeLikeAPerson(p, text);
    await pause(800, 2000);
    if (flat(await box.innerText()) !== flat(text)) throw new Error('send_dm: the message box does not hold exactly the message; nothing was sent');
  }
  const send = p.locator('main .msg-form__send-button');
  // With LinkedIn's "Press Enter to Send" setting there is no Send button.
  if ((await send.count()) > 0) {
    if (!(await until(() => send.first().isEnabled(), file ? 120_000 : 8000))) throw new Error('send_dm: the Send button stayed off; nothing was sent');
    await send.first().click();
  } else if (text) await p.keyboard.press('Enter');
  else throw new Error('send_dm: found no Send button; nothing was sent');
  const sent = await until(async () => (await mine()) > before, 20_000);
  await assertNotBlocked(p);
  if (await visible(p.locator('main').getByText(/^(failed to send|couldn.t send|not delivered)/i), 500)) throw new Error('send_dm: LinkedIn refused the message; it was not sent');
  if (!sent) throw new Error(`send_dm: the message does not show in the chat; ${unsure}`);
  return undefined;
}

// ---------- invitations ----------

const SENT = `${LI}/mynetwork/invitation-manager/sent/`;
const RECEIVED = `${LI}/mynetwork/invitation-manager/received/`;
// A minimised chat is a dialog as well.
const dialog = (p: Page) => p.locator('[role="dialog"]:not(:has([contenteditable="true"])), dialog[open]:not(:has([contenteditable="true"]))').filter({ visible: true });
const button = (scope: Page | Locator, name: string | RegExp) => scope.getByRole('button', { name, exact: true });

/** Every invitation on the open page, marking the button of one person's. */
async function inviteRows(p: Page, verb: 'Accept' | 'Withdraw', mark?: string): Promise<Invite[]> {
  return p.evaluate(({ verb, mark }) => {
    const own = `main :is(button, a)[aria-label^="${verb} "]`;
    document.querySelectorAll('[data-sb-target]').forEach((e) => e.removeAttribute('data-sb-target'));
    const out = [];
    for (const b of Array.from(document.querySelectorAll(own))) {
      let row = b.parentElement;
      while (row && !row.querySelector('a[href*="/in/"]')) row = row.parentElement;
      // A row with two of these buttons means the climb went past this one's own row.
      if (!row || row.querySelectorAll(own).length !== 1 || row.querySelector('a[href*="/newsletters/"], a[href*="/company/"]')) continue;
      const links = Array.from(row.querySelectorAll<HTMLAnchorElement>('a[href*="/in/"]'));
      const username = decodeURIComponent(new URL(links[0].href).pathname.split('/')[2] ?? '').toLowerCase();
      const lines = row.innerText.split('\n').map((l) => l.trim()).filter((l) => l && !/^((accept|ignore|withdraw|message)\s*)+$/i.test(l));
      if (username === mark) b.setAttribute('data-sb-target', '1');
      out.push({ username, name: links.map((a) => a.innerText.trim().split('\n')[0]).find(Boolean) ?? '', about: lines.join(' · ') });
    }
    return out;
  }, { verb, mark });
}

/** Opens the list of invitations and looks for one person's, scrolling a few screens down. `soFar` says what was done before. */
/** Opens a list of invitations, trying three times. An empty list still has its heading; without it nothing loaded. */
async function openInvites(p: Page, page: string, verb: 'Accept' | 'Withdraw', soFar: string) {
  for (let i = 0; i < 3; i++) {
    await open(p, page);
    if ((await visible(p.locator(`main [aria-label^="${verb} "]`), 10_000)) || (await visible(p.getByText('Manage invitations'), 2000))) return;
    await pause(3000, 6000);
  }
  throw new Error(`invitations: the list did not load; ${soFar}`);
}

async function findInvite(p: Page, page: string, verb: 'Accept' | 'Withdraw', username: string, soFar: string): Promise<boolean> {
  // A missing invitation proves something only in a list that loaded.
  await openInvites(p, page, verb, soFar);
  for (let i = 0, before = -1; i < 10; i++) {
    const rows = await inviteRows(p, verb, username);
    if (rows.some((r) => r.username === username)) return true;
    if (rows.length === before) return false;
    before = rows.length;
    await p.mouse.wheel(0, 3000);
    await p.locator(`main [aria-label^="${verb} "]`).last().scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => { /* an empty list has nothing to scroll to */ });
    await pause(1200, 2200);
  }
  return false;
}

export async function connect(p: Page, who: string, note?: string): Promise<string | undefined> {
  // The invitation lists the person under their current name, so an old one is swapped for it first.
  const username = await openProfile(p, 'connect', who, true);
  await open(p, `${LI}/preload/custom-invite/?vanityName=${encodeURIComponent(username)}`);
  const box = dialog(p).first();
  if (!(await visible(box, 12_000))) {
    throw new NotSupported('connect: LinkedIn offers no invitation to this person: you may be connected, already have one waiting, or they only allow Follow. Nothing was sent');
  }
  if (await visible(box.locator('input[type="email"], input[name="email"]'), 800)) {
    throw new NotSupported("connect: LinkedIn asks for this person's email address before inviting them; nothing was sent");
  }
  let left: string | undefined;
  if (note) {
    const area = box.locator('textarea');
    if (!(await visible(area, 500))) await tap('connect', 'the "Add a note" button', button(box, 'Add a note'));
    if (!(await visible(area, 6000))) {
      if (await visible(p.locator('[role="dialog"] a[href*="/premium/"], dialog[open] a[href*="/premium/"]'), 1500)) {
        throw new NotSupported('connect: no personal notes are left this month on this account; nothing was sent. It can still go without a note');
      }
      throw new Error('connect: the note box did not open; nothing was sent');
    }
    const words = await box.innerText();
    const max = Number(words.match(/\b0\s*\/\s*(\d{2,4})\b/)?.[1] ?? 0);
    if (max && note.length > max) throw new Error(`connect: the note has ${note.length} characters and this account allows ${max}; nothing was sent`);
    left = words.match(/(\d+) personali[sz]ed invitations? remaining/i)?.[1];
    await area.first().click();
    await typeLikeAPerson(p, note);
    await pause(800, 1800);
    if (flat(await area.first().inputValue()) !== flat(note)) throw new Error('connect: the note box does not hold exactly the note; nothing was sent');
    await tap('connect', 'the Send button', button(box, /^(Send invitation|Send)$/));
  } else {
    await tap('connect', 'the "Send without a note" button', button(box, /^(Send without a note|Send now)$/));
  }
  // The box closes when the invitation went out, and says so when the weekly limit stopped it.
  await until(async () => !(await box.isVisible()) || LIMIT.test(await box.innerText({ timeout: 1000 })), 10_000);
  await pause(1500, 3500);
  await assertNotBlocked(p);
  if (note && (await visible(box.locator('a[href*="/premium/"]'), 800)) && !(await visible(box.locator('textarea'), 300))) {
    throw new NotSupported('connect: LinkedIn refused the note because none are left this month; nothing was sent. It can still go without a note');
  }
  // The proof is the list of invitations sent.
  for (let i = 0; i < 2; i++) {
    if (await findInvite(p, SENT, 'Withdraw', username, unsure)) {
      return left && Number(left) > 0 ? `${Number(left) - 1} personal notes left this month` : undefined;
    }
    await pause(3000, 5000);
  }
  throw new Error(`connect: the invitation is not in the list of sent ones; ${unsure}`);
}

export async function withdrawInvite(p: Page, who: string): Promise<void> {
  const username = isId(who) ? await openProfile(p, 'withdraw_invite', who) : who;
  if (!(await findInvite(p, SENT, 'Withdraw', username, 'nothing was changed'))) throw new Error('withdraw_invite: no waiting invitation to this person was found; nothing was changed');
  await p.locator(TARGET).click();
  await tap('withdraw_invite', 'the Withdraw button in the question', button(dialog(p).first(), /^Withdraw/));
  await pause(2000, 4000);
  await assertNotBlocked(p);
  if (await findInvite(p, SENT, 'Withdraw', username, 'the invitation may or may not have been withdrawn')) throw new Error('withdraw_invite: the invitation is still in the list; it may or may not have been withdrawn');
}

/** The invitations waiting for the owner's answer, or with `sent` the ones he sent that wait for an answer. */
export async function readInvites(p: Page, limit: number, sent = false): Promise<Invite[]> {
  const verb = sent ? 'Withdraw' : 'Accept';
  await openInvites(p, sent ? SENT : RECEIVED, verb, 'nothing was read');
  await pause(1000, 2000);
  let rows = await inviteRows(p, verb);
  for (let i = 0; rows.length < limit && i < 10; i++) {
    await p.mouse.wheel(0, 3000);
    await pause(1200, 2200);
    const more = await inviteRows(p, verb);
    if (more.length === rows.length) break;
    rows = more;
  }
  return rows.slice(0, limit);
}

export async function acceptInvite(p: Page, who: string): Promise<void> {
  const username = isId(who) ? await openProfile(p, 'accept_invite', who) : who;
  if (!(await findInvite(p, RECEIVED, 'Accept', username, 'nothing was changed'))) throw new Error('accept_invite: no waiting invitation from this person was found; nothing was changed');
  await p.locator(TARGET).click();
  await pause(2000, 4000);
  await assertNotBlocked(p);
  if (await findInvite(p, RECEIVED, 'Accept', username, 'the invitation may or may not have been accepted')) throw new Error('accept_invite: the invitation is still waiting; it may or may not have been accepted');
}

// ---------- one post ----------

// Comments carry the same label on an icon, not on a button.
const reaction = (p: Page) => p.locator('main button[aria-label^="Reaction button state:"]').first();
const postMenu = (p: Page) => p.locator('main button[aria-label^="Open control menu for post"]');
const menuItem = (p: Page, name: string) =>
  p.locator('[role="menuitem"], [role="button"], button').filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) }).filter({ visible: true });

/** Opens a menu. LinkedIn closes one when the page scrolls, as it does when the click itself brings the button into view. */
async function openMenu(p: Page, op: string, what: string, loc: Locator) {
  const b = await need(op, what, loc);
  for (let i = 0; i < 3; i++) {
    await b.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => { /* the click below says so when it cannot be reached */ });
    await pause(800, 1500);
    await tap(op, what, b);
    if (await until(async () => (await b.getAttribute('aria-expanded')) === 'true', 2500)) return;
  }
  throw new Error(`${op}: ${what} opened no menu; nothing was done`);
}

async function openPost(p: Page, op: string, url: string) {
  await open(p, url);
  if (!(await visible(reaction(p), 15_000))) throw new Error(`${op}: the post did not open; it may be deleted or not visible to this account. Nothing was done`);
  const id = url.match(/:(\d+)\/$/)?.[1];
  if (!/^\/(feed\/update|posts)\//.test(new URL(p.url()).pathname) || !id) throw new Error(`${op}: LinkedIn opened a different page than that post; nothing was done`);
}

const liked = async (p: Page) => !/no reaction/i.test((await reaction(p).getAttribute('aria-label')) ?? '');

export async function setLike(p: Page, url: string, on: boolean): Promise<string | undefined> {
  const op = on ? 'like_post' : 'unlike_post';
  await openPost(p, op, url);
  if ((await liked(p)) === on) return on ? 'already had a reaction' : 'was not liked';
  await reaction(p).click();
  if (!(await until(async () => (await liked(p)) === on, 6000))) throw new Error(`${op}: the button did not change; it may or may not have gone through, so it was not retried`);
  await pause(1000, 2000);
  await assertNotBlocked(p);
  return undefined;
}

/** This account's own comments with exactly this text, newest last; marks the options button of the last one. */
async function ownComments(p: Page, owner: string, text: string): Promise<number> {
  return p.evaluate(({ owner, text }) => {
    const flat = (t: string) => t.replace(/\s+/g, ' ').trim();
    document.querySelectorAll('[data-sb-target]').forEach((e) => e.removeAttribute('data-sb-target'));
    const mine = Array.from(document.querySelectorAll('main [id^="replaceableComment_"]')).filter((c) => {
      const author = c.querySelector<HTMLAnchorElement>('a[href*="/in/"], a[href*="/company/"]');
      const path = author ? decodeURIComponent(new URL(author.href).pathname).toLowerCase() : '';
      const body = c.querySelector<HTMLElement>('[data-testid="expandable-text-box"]');
      return path.startsWith(`/in/${owner}/`) && !!body && flat(body.innerText) === flat(text);
    });
    mine.at(-1)?.querySelector('button[aria-label^="View more options"]')?.setAttribute('data-sb-target', '1');
    return mine.length;
  }, { owner, text });
}

export async function comment(p: Page, owner: string, url: string, text: string): Promise<void> {
  await openPost(p, 'comment', url);
  const boxes = p.locator(`main ${EDITOR}[aria-label="Text editor for creating comment"]`);
  if (!(await visible(boxes, 3000))) await tap('comment', 'the Comment button', p.locator('main button[aria-label="Comment"]'));
  const box = await need('comment', 'the comment box', boxes);
  if (flat(await box.innerText())) throw new Error('comment: the box holds an unsent draft; nothing was posted');
  const before = await ownComments(p, owner, text);
  await box.click();
  await typeLikeAPerson(p, text);
  await pause(800, 2000);
  if (flat(await box.innerText()) !== flat(text)) throw new Error('comment: the box does not hold exactly the comment; nothing was posted');
  // The button that posts sits in the box's own frame; the one that only opens the box is further out.
  const marked = await box.evaluate((e) => {
    document.querySelectorAll('[data-sb-target]').forEach((x) => x.removeAttribute('data-sb-target'));
    for (let up = e.parentElement; up && up.tagName !== 'MAIN'; up = up.parentElement) {
      const b = Array.from(up.querySelectorAll('button')).find((x) => /^(comment|post)$/i.test(x.innerText.trim()) && !x.hasAttribute('aria-label'));
      if (b) return b.setAttribute('data-sb-target', '1'), true;
    }
    return false;
  });
  if (!marked) throw new Error('comment: could not find the button that posts it; nothing was posted');
  await p.locator(TARGET).click();
  const up = await until(async () => (await ownComments(p, owner, text)) > before, 15_000);
  await assertNotBlocked(p);
  if (!up) throw new Error(`comment: it does not show under the post; ${unsure}`);
}

export async function deleteComment(p: Page, owner: string, url: string, text: string): Promise<void> {
  await openPost(p, 'delete_comment', url);
  const count = async () => {
    await visible(p.locator('main [id^="replaceableComment_"]'), 8000);
    for (let i = 0; i < 5; i++) {
      const n = await ownComments(p, owner, text);
      const more = p.locator('main button').filter({ hasText: /^\s*(load|see|show) more comments\s*$/i });
      if (n || !(await visible(more, 800))) return n;
      await more.first().click();
      await pause(1500, 2500);
    }
    return 0;
  };
  const before = await count();
  if (!before) throw new Error("delete_comment: no comment of this account has exactly that text; nothing was deleted");
  await openMenu(p, 'delete_comment', "the comment's menu", p.locator(TARGET));
  await tap('delete_comment', 'Delete in the comment menu', menuItem(p, 'Delete'));
  await tap('delete_comment', 'the Delete button in the question', button(dialog(p).first(), 'Delete'));
  await pause(2000, 3500);
  await assertNotBlocked(p);
  await openPost(p, 'delete_comment', url);
  if ((await count()) >= before) throw new Error('delete_comment: the comment is still there; it may or may not have been deleted, so it was not retried');
}

export async function deletePost(p: Page, url: string): Promise<void> {
  await openPost(p, 'delete_post', url);
  await openMenu(p, 'delete_post', "the post's menu", postMenu(p));
  const item = menuItem(p, 'Delete post');
  if (!(await visible(item, 5000))) throw new Error("delete_post: the menu has no Delete, so this is probably not the account's own post; nothing was deleted");
  await item.first().click();
  await tap('delete_post', 'the Delete button in the question', button(dialog(p).first(), 'Delete'));
  await pause(3000, 5000);
  await assertNotBlocked(p);
  await open(p, url);
  if (await visible(reaction(p), 6000)) throw new Error('delete_post: the post still opens; it may or may not have been deleted, so it was not retried');
}

// ---------- writing a post ----------

const shareBox = (p: Page) => p.locator('[role="dialog"], dialog[open]').filter({ has: p.locator(EDITOR) }).filter({ visible: true }).first();
const DONE = /(re)?post (was |is )?success|successfully (re)?posted|your (re)?post (was|has been) (shared|posted)|view (re)?post/i;

/** Writes the text, checks the audience, presses Post, and waits for LinkedIn's confirmation. Returns the new link. */
async function publish(p: Page, op: string, text: string | undefined): Promise<string | undefined> {
  const box = shareBox(p);
  const editor = await need(op, 'the post editor', box.locator(EDITOR), 15_000);
  if (flat(await editor.innerText())) throw new Error(`${op}: the editor holds an unfinished draft; nothing was posted. Post or discard it on LinkedIn first`);
  if (!(await visible(box.getByText('Post to Anyone'), 5000))) throw new Error(`${op}: LinkedIn is set to post to a smaller audience than anyone; nothing was posted. Set it back on LinkedIn first`);
  if (text) {
    await editor.click();
    await typeLikeAPerson(p, text, [20, 60]);
    await pause(1000, 2500);
    if (flat(await editor.innerText()) !== flat(text)) throw new Error(`${op}: the editor does not hold exactly the text; nothing was posted`);
  }
  const post = button(box, /^(Post|Repost)$/);
  if (!(await until(() => post.isEnabled(), 120_000))) throw new Error(`${op}: the Post button stayed off; nothing was posted`);
  await post.click();
  return confirmed(p, op);
}

/** LinkedIn's notice after a post or repost, and the link in it. */
async function confirmed(p: Page, op: string): Promise<string | undefined> {
  const said = await p.getByText(DONE).first().waitFor({ state: 'visible', timeout: timing.scale === 0 ? 1500 : 180_000 }).then(() => true, () => false);
  await assertNotBlocked(p);
  if (!said) throw new Error(`${op}: LinkedIn showed no confirmation; ${unsure}`);
  const href = await p.locator('a[href*="/feed/update/"]').filter({ hasText: /view (re)?post/i }).first().getAttribute('href', { timeout: 2000 }).catch(() => null);
  const urn = href && decodeURIComponent(href).match(/urn:li:(?:activity|share|ugcPost):\d+/)?.[0];
  return urn ? `${LI}/feed/update/${urn}/` : undefined;
}

export async function post(p: Page, text: string | undefined, files: string[]): Promise<string | undefined> {
  await open(p, `${LI}/feed/`);
  await tap('post', '"Start a post"', p.locator('main').getByRole('button', { name: 'Start a post' }), 15_000);
  await need('post', 'the post editor', shareBox(p).locator(EDITOR), 15_000);
  if (files.length) {
    const media = await need('post', 'the Media button', shareBox(p).locator('button[aria-label="Media"]'));
    const [chooser] = await Promise.all([p.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null), media.click()]);
    if (chooser) await chooser.setFiles(files);
    else {
      const input = p.locator('[role="dialog"] input[type="file"], dialog[open] input[type="file"]').first();
      await input.setInputFiles(files, { timeout: 8000 }).catch(() => {
        throw new Error('post: LinkedIn did not take the files; nothing was posted');
      });
    }
    await pause(2500, 4500);
    const next = button(p.locator('[role="dialog"], dialog[open]'), 'Next').first();
    if (!(await until(() => next.isEnabled(), 120_000))) throw new Error('post: the files did not load; nothing was posted');
    await next.click();
  }
  return publish(p, 'post', text);
}

export async function repost(p: Page, url: string, text?: string): Promise<string | undefined> {
  await openPost(p, 'repost', url);
  await openMenu(p, 'repost', 'the Repost button', p.locator('main button[aria-label^="Repost"]'));
  const choice = menuItem(p, text ? 'Repost with thoughts' : 'Repost instantly');
  if (!(await visible(choice, 5000))) {
    const choices = p.locator('[role="menuitem"], [role="button"], button').filter({ hasText: text ? /^\s*Repost with/ : /^\s*(Repost instantly|Instantly repost)/ }).filter({ visible: true });
    if (!(await visible(choices, 1000))) throw new NotSupported('repost: LinkedIn does not offer to repost this post; nothing was done');
    await choices.first().click();
  } else await choice.first().click();
  return text ? publish(p, 'repost', text) : confirmed(p, 'repost');
}
