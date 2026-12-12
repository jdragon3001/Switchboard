// Runs the real browser driver in headless Chrome against a mock instagram.com served from memory.
// This proves the flow logic (the order of steps, error messages, temp files, mobile relaunch). It does not
// prove Instagram's real selectors: those need a live session.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Blocked, NotSupported, WrongAccount } from '../src/driver.ts';

const haveChrome = existsSync('/Applications/Google Chrome.app');
const dataDir = mkdtempSync(join(tmpdir(), 'sb-browser-test-'));
process.env.SWITCHBOARD_DATA = dataDir;

const events: Record<string, unknown>[] = [];
let shared = false;
let signedAs: string | null = 'igtestuser';
let driver: import('../src/driver.ts').Driver;

const page = (body: string, script = '') =>
  `<!doctype html><html><body>${body}<script>
const log=(o)=>fetch('/__log',{method:'POST',body:JSON.stringify(o)});${script}</script></body></html>`;

const avatar = () =>
  signedAs
    ? `<nav><a href="/${signedAs}/"><img alt="${signedAs}'s profile picture"></a></nav>`
    : '<nav></nav>';
// a feed author's link: same shape as the nav avatar but with the username as text, so it must be ignored
const feedAuthor = '<a href="/someoneelse/"><img alt="someoneelse\'s profile picture">someoneelse</a>';

const desktopHome = () => page(`${feedAuthor}${avatar()}
<nav><svg aria-label="Post" width="24" height="24" id="np"><rect width="24" height="24"/></svg></nav>
<div role="dialog" id="dlg" style="display:none">
  <div>Create new post</div>
  <div>Select from computer</div>
  <input type="file" id="f" multiple style="display:none">
  <div id="notice" style="display:none">Video posts are now shared as reels <div role="button" id="ok">OK</div></div>
  <div id="s1" style="display:none">Crop <div role="button" id="n1">Next</div></div>
  <div id="s2" style="display:none">Edit <div role="button" id="n2">Next</div></div>
  <div id="s3" style="display:none"><div contenteditable="true" role="textbox" aria-label="Write a caption..." id="cap"></div><div role="button" id="share">Share</div></div>
  <div id="done" style="display:none">Your post has been shared</div>
</div>`, `
const $=(i)=>document.getElementById(i);
$('np').onclick=()=>{$('dlg').style.display='block'};
$('f').onchange=(e)=>{window.n=e.target.files.length;$('notice').style.display='block'};
$('ok').onclick=()=>{$('notice').style.display='none';$('s1').style.display='block'};
$('n1').onclick=()=>{$('s1').style.display='none';$('s2').style.display='block'};
$('n2').onclick=()=>{$('s2').style.display='none';$('s3').style.display='block'};
$('share').onclick=()=>{log({ev:'share',caption:$('cap').innerText,files:window.n}).then(()=>{$('s3').style.display='none';$('done').style.display='block'})};`);

const mobileHome = () => page(`${avatar()}
<div id="notice">The messaging tab has a new look <div role="button" id="ok">OK</div></div>
<header><svg aria-label="Create" width="24" height="24" id="plus"><rect width="24" height="24"/></svg></header>
<div id="menu" style="display:none"><div id="mpost">Post</div><div id="mstory">Story</div></div>
<input type="file" id="f" style="display:none">`, `
const $=(i)=>document.getElementById(i);
log({ev:'mobile-ua',ua:navigator.userAgent,touch:navigator.maxTouchPoints});
$('ok').onclick=()=>{$('notice').style.display='none';log({ev:'notice-dismissed'})};
$('plus').onclick=()=>{$('menu').style.display='block'};
$('mpost').onclick=()=>log({ev:'WRONG-feed-post'});
$('mstory').onclick=()=>$('f').click();
$('f').onchange=()=>{location.href='/create/story/'};`);

const storyEditor = page(`<div role="button" id="add">Add to your story</div>`, `
document.getElementById('add').onclick=()=>log({ev:'story'}).then(()=>{location.href='/'});`);

const profile = () => page(`<main><a href="/p/${shared ? 'NEW' : 'OLD'}/">grid</a></main>`);

const postPage = (icons = 0) => page(`<main>
<form><textarea aria-label="Add a comment…" id="ta"></textarea><div role="button" id="pb">Post</div></form>
<div id="bar">${'<svg aria-label="Repost" class="rp" width="24" height="24"><rect width="24" height="24"/></svg>'.repeat(icons)}</div></main>`, `
document.getElementById('pb').onclick=()=>{log({ev:'comment',text:document.getElementById('ta').value});document.getElementById('ta').value=''};
const bar=document.getElementById('bar');
// like Instagram: the last icon is the action-bar one; clicking it with 1 icon reposts (adds the badge), with 2 it undoes
bar.onclick=(e)=>{const n=bar.querySelectorAll('.rp').length; if(!e.target.closest('.rp')||n===0)return;
  if(n===1){log({ev:'repost'});bar.insertAdjacentHTML('afterbegin','<svg aria-label="Repost" class="rp" width="24" height="24"><rect width="24" height="24"/></svg>')} else {log({ev:'UNDO-repost'})}};`);

before(async () => {
  if (!haveChrome) return;
  const { createBrowserDriver } = await import('../src/browser.ts');
  driver = createBrowserDriver({
    fast: true,
    headless: true,
    onContext: async (ctx) => {
      await ctx.addCookies([{ name: 'sessionid', value: 'x', url: 'https://www.instagram.com' }]);
      await ctx.route('https://www.instagram.com/**', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const ua = req.headers()['user-agent'] ?? '';
        const html = (b: string) => route.fulfill({ status: 200, contentType: 'text/html', body: b });
        if (url.pathname === '/__log') {
          const e = JSON.parse(req.postData() ?? '{}');
          events.push(e);
          if (e.ev === 'share') shared = true;
          return route.fulfill({ status: 200, body: 'ok' });
        }
        if (url.pathname === '/') return html(/Android/.test(ua) ? mobileHome() : desktopHome());
        if (url.pathname === '/create/story/') return html(storyEditor);
        if (url.pathname === '/binaryheart/') return html(profile());
        if (url.pathname === '/p/blocked/') return html(page('<main>Try again later. We limit how often you can do certain things</main>'));
        if (url.pathname === '/p/rep/') return html(postPage(1));
        if (url.pathname === '/p/repdone/') return html(postPage(2));
        if (url.pathname.startsWith('/p/')) return html(postPage());
        return route.fulfill({ status: 404, body: '' });
      });
    },
  });
  driver.expectOwner('acct', 'igtestuser');
});

after(async () => {
  await driver?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const skip = haveChrome ? false : 'Google Chrome is not installed';
const img = join(dataDir, 'a.png');
writeFileSync(img, 'x');

test('comment types into the box and presses Post', { skip }, async () => {
  await driver.comment('acct', 'https://www.instagram.com/p/abc/', 'great shot');
  assert.deepEqual(events.at(-1), { ev: 'comment', text: 'great shot' });
});

test('comment on a block page reports blocked', { skip }, async () => {
  await assert.rejects(driver.comment('acct', 'https://www.instagram.com/p/blocked/', 'x'), Blocked);
});

test('post goes Create, Post, files, Next, Next, caption, Share and returns the new url', { skip }, async () => {
  const url = await driver.post('acct', 'binaryheart', [img, img, img], 'Line one\nLine two');
  assert.deepEqual(events.at(-1), { ev: 'share', caption: 'Line one\nLine two', files: 3 });
  assert.equal(url, 'https://www.instagram.com/p/NEW/');
});

test('story relaunches the profile as a phone, uploads, and the next job is back on desktop', { skip }, async () => {
  await driver.story('acct', img);
  assert.ok(events.some((e) => e.ev === 'story'));
  assert.ok(events.some((e) => e.ev === 'notice-dismissed'));
  assert.ok(!events.some((e) => e.ev === 'WRONG-feed-post'));
  const m = events.find((e) => e.ev === 'mobile-ua') as { ua: string; touch: number };
  assert.match(m.ua, /Android.*Mobile/);
  assert.ok(m.touch > 0);
  const before = events.length;
  await driver.comment('acct', 'https://www.instagram.com/p/abc/', 'back on desktop');
  assert.deepEqual(events.slice(before), [{ ev: 'comment', text: 'back on desktop' }]);
});

test('repost with one icon clicks it once and confirms the second icon', { skip }, async () => {
  const before = events.length;
  assert.equal(await driver.repost('acct', 'https://www.instagram.com/p/rep/'), undefined);
  assert.deepEqual(events.slice(before), [{ ev: 'repost' }]);
});

test('repost on an already reposted post does not click (a click would undo it)', { skip }, async () => {
  const before = events.length;
  assert.equal(await driver.repost('acct', 'https://www.instagram.com/p/repdone/'), 'already reposted');
  assert.equal(events.length, before);
});

test('repost with no Repost button is not_supported', { skip }, async () => {
  await assert.rejects(driver.repost('acct', 'https://www.instagram.com/p/abc/'), NotSupported);
});

test('reel falls back to the Post menu item and shares', { skip }, async () => {
  await driver.reel('acct', 'binaryheart', img, 'a reel');
  assert.deepEqual(events.at(-1), { ev: 'share', caption: 'a reel', files: 1 });
});

test('identity: the first action after a launch passes only for the owner; feed avatars do not count', { skip }, async () => {
  await driver.close();
  signedAs = 'igtestuser';
  const before = events.length;
  await driver.comment('acct', 'https://www.instagram.com/p/abc/', 'as the owner');
  assert.deepEqual(events.slice(before), [{ ev: 'comment', text: 'as the owner' }]);
});

test('identity: the result is cached for the browser context', { skip }, async () => {
  signedAs = 'someoneelse'; // changes after the check; the same context is not checked again
  await driver.comment('acct', 'https://www.instagram.com/p/abc/', 'still cached');
  assert.deepEqual(events.at(-1), { ev: 'comment', text: 'still cached' });
});

test('identity: a different signed-in user fails as needs_login before anything is done', { skip }, async () => {
  await driver.close();
  signedAs = 'wronguser';
  const before = events.length;
  await assert.rejects(driver.comment('acct', 'https://www.instagram.com/p/abc/', 'must not post'), (e: Error) =>
    e instanceof WrongAccount && /signed in as @wronguser, expected @igtestuser/.test(e.message));
  assert.equal(events.length, before);
  await assert.rejects(driver.post('acct', 'binaryheart', [img], 'no'), WrongAccount);
  assert.equal(events.length, before);
});

test('identity: no signed-in avatar fails rather than proceeding', { skip }, async () => {
  await driver.close();
  signedAs = null;
  const before = events.length;
  await assert.rejects(driver.comment('acct', 'https://www.instagram.com/p/abc/', 'x'), /could not find the signed-in avatar/);
  assert.equal(events.length, before);
  signedAs = 'igtestuser';
});

test('identity is checked again on the mobile launch for a story', { skip }, async () => {
  await driver.close();
  signedAs = 'wronguser';
  const before = events.length;
  await assert.rejects(driver.story('acct', img), WrongAccount);
  assert.ok(!events.slice(before).some((e) => e.ev === 'story'));
  signedAs = 'igtestuser';
});
