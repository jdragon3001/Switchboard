// The undo and edit ops, run in headless Chrome against a mock instagram.com. Proves flow logic and the
// safety rules (own content only, exact match, confirm dialogs, verify before reporting). Instagram's real
// confirm dialogs and verification pages have not been seen live.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotSupported } from '../src/driver.ts';

const haveChrome = existsSync('/Applications/Google Chrome.app');
const dataDir = mkdtempSync(join(tmpdir(), 'sb-undo-test-'));
process.env.SWITCHBOARD_DATA = dataDir;
const skip = haveChrome ? false : 'Google Chrome is not installed';

const events: Record<string, unknown>[] = [];
const st = {
  liked: true,
  reposted: true,
  deleted: false,
  caption: 'old caption',
  comments: [
    { author: 'igtestuser', text: 'hello', t: '2026-01-01T00:00:00Z' },
    { author: 'bob', text: 'hello', t: '2026-01-02T00:00:00Z' },
    { author: 'igtestuser', text: 'hello', t: '2026-01-03T00:00:00Z' },
  ],
  dm1: [
    { from: 'them', text: 'bye' },
    { from: 'me', text: 'first of mine, must stay' },
    { from: 'me', text: 'bye' },
    { from: 'them', text: 'hey' },
  ],
  stories: ['111', '222', '333'],
  request: 'waiting' as 'waiting' | 'accepted' | 'deleted',
  hiddenOpens: false,
};
let driver: import('../src/driver.ts').Driver;

const page = (body: string, script = '') =>
  `<!doctype html><html><body style="margin:0">${body}<script>
const $=(i)=>document.getElementById(i);
const log=(o)=>fetch('/__log',{method:'POST',body:JSON.stringify(o)});${script}</script></body></html>`;

// A suggested account's avatar comes first and looks the same as the signed-in one.
const home = page(`<main><a href="/stranger/"><img alt="stranger's profile picture"></a></main><nav><a href="/igtestuser/"><img alt="igtestuser's profile picture"></a></nav>`);

const dialogs = (menu: string, confirmVerb: string, onConfirm: string) => `
<div role="dialog" id="menu" style="display:none">${menu}</div>
<div role="dialog" id="confirm" style="display:none">${confirmVerb}? <div role="button" id="cv">${confirmVerb}</div><div role="button" id="cc">Cancel</div></div>`;

const ownPost = () =>
  st.deleted
    ? page('<main>Sorry, this page isn\'t available.</main>')
    : page(`<section><main>
<svg aria-label="More options" id="more" width="20" height="20"><rect width="20" height="20"/></svg>
<div id="caption">${st.caption}</div>
<svg aria-label="Like" id="heart" width="10" height="10"><rect width="10" height="10"/></svg>
<section>${st.liked ? '<svg aria-label="Unlike" id="like" width="20" height="20"><rect width="20" height="20"/></svg>' : '<svg aria-label="Like" id="like" width="20" height="20"><rect width="20" height="20"/></svg>'}
<svg aria-label="Comment" width="20" height="20"><rect width="20" height="20"/></svg></section>
<div id="rp">${'<svg aria-label="Repost" class="rp" width="20" height="20"><rect width="20" height="20"/></svg>'.repeat(st.reposted ? 2 : 1)}</div>
<div>${st.comments.map((c, i) => `<div class="c" data-i="${i}"><img alt=""><div><div><span><a href="/${c.author}/">${c.author}</a></span> <a role="link" href="/p/own/c/${i}/"><time datetime="${c.t}">t</time></a></div><div><span>${c.text}</span></div><div role="button">Reply</div></div>
<svg aria-label="Comment Options" class="co" width="10" height="10"><rect width="10" height="10"/></svg></div>`).join('')}</div>
</main></section>
${dialogs('<div role="button" id="mdel">Delete</div><div role="button" id="medit">Edit</div><div role="button">Cancel</div>', 'Delete', '')}
<div role="dialog" id="editdlg" style="display:none">Edit info <div contenteditable="true" aria-label="Add a caption..." id="ebox">${st.caption}</div><div role="button" id="done">Done</div></div>`, `
let mode='';
$('more').onclick=()=>{mode='post';$('menu').style.display='block'};
document.querySelectorAll('.co').forEach(el=>el.onclick=()=>{mode='comment:'+el.closest('.c').dataset.i;$('menu').style.display='block'});
$('mdel').onclick=()=>{$('menu').style.display='none';$('confirm').style.display='block'};
$('cv').onclick=()=>{$('confirm').style.display='none';log(mode==='post'?{ev:'delete-post'}:{ev:'delete-comment',i:Number(mode.split(':')[1])})};
$('medit').onclick=()=>{$('menu').style.display='none';$('editdlg').style.display='block'};
$('done').onclick=()=>{log({ev:'caption',text:$('ebox').innerText});$('editdlg').style.display='none'};
$('heart').onclick=()=>log({ev:'comment-heart'});
$('like').onclick=()=>log({ev:$('like').getAttribute('aria-label')==='Unlike'?'unlike':'like'}).then(()=>location.reload());
$('rp').onclick=(e)=>{if(!e.target.closest('.rp'))return;const n=document.querySelectorAll('.rp').length;if(n===2){log({ev:'unrepost'});document.querySelector('.rp').remove()}};`);

const theirPost = page(`<main><svg aria-label="More options" id="more" width="20" height="20"><rect width="20" height="20"/></svg></main>
<div role="dialog" id="menu" style="display:none"><div role="button">Report</div><div role="button">Cancel</div></div>`, `$('more').onclick=()=>{$('menu').style.display='block'};`);

// Same shape as the live page (2026-12-11): rows are buttons without links, a tall note sits above them, and New
// message searches by username.
const row = (name: string, preview: string, weight: number) =>
  `<div role="button" style="width:399px;height:72px"><img width="40" height="40"><span style="display:block">${name}</span><span style="display:block;font-weight:${weight}">${preview}</span></div>`;
const inbox = page(`<div role="dialog" id="noti" style="position:fixed;inset:0;background:#fff">Turn on Notifications <div role="button">Turn On</div><div role="button" onclick="document.getElementById('noti').remove()">Not Now</div></div>
<main><div role="navigation" aria-label="Thread list"><div role="button" style="width:145px;height:30px">igtestuser</div>
<div role="button" style="width:96px;height:140px"><img width="40" height="40">What's new...<br>Your note</div>
${row('Jack Wilber', 'hey', 700)}${row('Dana Smith', 'hello there', 400)}${row('Sam', 'one', 400)}${row('Sam', 'two', 400)}${row('The Group', 'hi all', 400)}</div>
<svg aria-label="New message" id="new" width="20" height="20"><rect width="20" height="20"/></svg></main>
<div role="dialog" id="dlg" style="display:none"><input name="queryBox">
${['jackw.fan', 'jackw', 'dana', 'stranger'].map((u) => `<div><div>Someone<br>${u}</div><div><input type="checkbox" name="IGDRecipientContactSearchResultCheckbox" data-u="${u}"></div></div>`).join('')}
<div role="button" id="chat">Chat</div></div>`, `
fetch('/api/graphql');
$('new').onclick=()=>{$('dlg').style.display='block'};
$('chat').onclick=()=>{location.href='/direct/t/'+({'jackw.fan':3,jackw:1,dana:2,stranger:4})[document.querySelector('input:checked').dataset.u]+'/'};`);

// What the live page loads to draw its list (2026-12-11), one JSON answer per line.
const threadData = (list: [title: string, snippet: string, key: number, ...users: string[]][]) =>
  list.map(([thread_title, igd_snippet, thread_key, ...users]) =>
    JSON.stringify({ data: { box: { threads_by_folder: { edges: [{ node: { as_ig_direct_thread: {
      thread_title, thread_key: String(thread_key), is_group: users.length > 1, users: users.map((username) => ({ username })),
      slide_messages: { edges: [{ node: { igd_snippet } }] } } } }] } } } })).join('\n');
const inboxData = threadData([
  ['Jack Wilber', 'hey', 1, 'jackw'], ['Dana Smith', 'hello there', 2, 'dana'], ['Sam', 'one', 7, 'sam.a'], ['Sam', 'two', 8, 'sam.b'],
  ['The Group', 'hi all', 9, 'dana', 'jackw'],
]);
const requests = () => page(`<main><div role="navigation" aria-label="Thread list"><div role="button" style="width:399px;height:72px">Hidden Requests</div>
${st.request === 'waiting' ? row('A Stranger', 'buy this', 700) : ''}</div><div role="button">Delete 1</div></main>`, "fetch('/api/graphql?requests')");

const LONG = 'a long message from them that reaches well past the middle of the whole page';
const thread = (n: string) => {
  const user = { 1: 'jackw', 2: 'dana', 3: 'jackw.fan', 4: 'stranger' }[n] ?? '';
  const waiting = n === '4' && st.request === 'waiting';
  const msgs = n === '1' ? st.dm1 : n === '4' ? [
    { from: 'them', text: 'buy <img width="20" height="20">this' },
    { from: 'them', text: '<img width="150" height="90" src="https://scontent.cdninstagram.com/cat.jpg">' },
    { from: 'them', text: '<img width="150" height="90" src="https://evil.example/x.jpg">' },
    { from: 'them', text: '<a href="https://www.instagram.com/p/abc/?x=1">a post</a>' },
    { from: 'me', text: '<svg width="10" height="10"></svg>' },
  ] : [{ from: 'them', text: LONG }, { from: 'me', text: 'ok' }];
  return page(`<main style="display:flex;width:1200px"><div style="width:400px">list</div><div role="group" style="width:800px">
<a href="/${user}/" aria-label="Open the profile page of ${user}">${user}</a>
${msgs.map((m, i) => `<div class="line" data-i="${i}" style="display:flex;justify-content:${m.from === 'me' ? 'flex-end' : 'flex-start'}"><div role="article" aria-roledescription="message" style="width:${m.text === LONG ? 600 : 200}px"><div dir="auto">${m.text}</div></div>
<div role="button" aria-label="See more options for message from ${m.from === 'me' ? 'igtestuser' : user}" class="mo" style="opacity:0;width:10px;height:10px;order:-1"></div></div>`).join('')}
${waiting ? '<div role="button">Delete 1</div><div role="button">Block</div><div role="button" id="rdel">Delete</div><div role="button" id="racc">Accept</div>' : ''}<div id="new"></div><div role="textbox" contenteditable="true" id="box" style="width:300px;height:20px${waiting ? ';display:none' : ''}"></div><input type="file" id="file"><div id="chip"></div>
<div role="button" id="send"><svg aria-label="Send" width="10" height="10"><rect width="10" height="10"/></svg></div></div></main>
${dialogs('<div role="button" id="fwd">Forward</div><div role="button" id="uns"><svg width="10" height="10"><title>Unsend</title></svg>Unsend</div>', 'Unsend', '')}
<div role="dialog" id="rconf" style="display:none">Delete chat?<div role="button" id="rcv">Delete</div></div><div role="dialog" id="rtab" style="display:none"><div role="button" id="rpri">Primary</div><div role="button">General</div></div>`, `
if($('racc')){$('racc').onclick=()=>{$('rtab').style.display='block'};$('rpri').onclick=()=>{$('rtab').style.display='none';log({ev:'request',to:'accepted'})};
$('rdel').onclick=()=>{$('rconf').style.display='block'};$('rcv').onclick=()=>{$('rconf').style.display='none';log({ev:'request',to:'deleted'})}}
let idx=-1;
const add=(h,failed)=>{$('new').insertAdjacentHTML('beforeend','<div style="display:flex;justify-content:flex-end"><div role="article" aria-roledescription="message" style="width:200px">'+h+'</div></div>'+(failed?'<div>Failed to send</div>':''))};
$('box').onkeydown=(e)=>{if(e.key!=='Enter'||e.shiftKey)return;e.preventDefault();const t=$('box').innerText;$('box').innerText='';if(t!=='vanish')add(t,t==='refuse me')};
$('file').onchange=()=>{$('chip').innerHTML='<div role="button" aria-label="Remove attachment: x.jpg">x</div>'};
$('send').onclick=()=>{$('chip').innerHTML='';add('<img width="150" height="50">',${n === '2'})};
document.querySelectorAll('.mo').forEach(el=>el.onclick=()=>{idx=Number(el.closest('.line').dataset.i);$('menu').style.display='block'});
$('uns').onclick=()=>{$('menu').style.display='none';$('confirm').style.display='block'};
$('cv').onclick=()=>{log({ev:'unsend',i:idx}).then(()=>location.reload())};`);
};

// Like the live viewer: it moves on by itself unless paused, and there is no Next on the last story.
const storyPage = (id: string) =>
  page(`<main><time datetime="2026-01-01T00:00:${id.slice(0, 2)}Z">1m</time>${st.stories.at(-1) === id ? '' : '<svg aria-label="Next" id="next" width="20" height="20"><rect width="20" height="20"/></svg>'}<svg aria-label="Pause" id="pause" width="20" height="20"><rect width="20" height="20"/></svg><svg aria-label="Menu" id="menus" width="20" height="20"><rect width="20" height="20"/></svg></main>
${dialogs('<div role="button" id="del">Delete</div><div role="button">About this account</div>', 'Delete', '')}`, `
const list=${JSON.stringify(st.stories)};const i=list.indexOf('${id}');
const go=()=>{location.href=i+1<list.length?'/stories/igtestuser/'+list[i+1]+'/':'/'};
const timer=setTimeout(go,700);$('pause').onclick=()=>{clearTimeout(timer);$('pause').remove()};
if($('next'))$('next').onclick=go;
$('menus').onclick=()=>setTimeout(()=>{$('menu').style.display='block'},900);
$('del').onclick=()=>{$('menu').style.display='none';$('confirm').style.display='block'};
$('cv').onclick=()=>{log({ev:'delete-story',id:'${id}'}).then(()=>{location.href='/'})};`);

before(async () => {
  if (!haveChrome) return;
  const { createBrowserDriver } = await import('../src/browser.ts');
  driver = createBrowserDriver({
    fast: true,
    headless: true,
    onContext: async (ctx) => {
      await ctx.addCookies([{ name: 'sessionid', value: 'x', url: 'https://www.instagram.com' }]);
      ctx.request.get = (async (url: string) => {
        assert.equal(url, 'https://scontent.cdninstagram.com/cat.jpg');
        return { ok: () => true, headers: () => ({ 'content-type': 'image/jpeg' }), body: async () => Buffer.from('CAT') };
      }) as never;
      await ctx.route('https://www.instagram.com/**', async (route) => {
        const url = new URL(route.request().url());
        const html = (b: string) => route.fulfill({ status: 200, contentType: 'text/html', body: b });
        if (url.pathname === '/__log') {
          const e = JSON.parse(route.request().postData() ?? '{}');
          events.push(e);
          if (e.ev === 'unlike') st.liked = false;
          if (e.ev === 'like') st.liked = true;
          if (e.ev === 'unrepost') st.reposted = false;
          if (e.ev === 'delete-post') st.deleted = true;
          if (e.ev === 'caption') st.caption = e.text;
          if (e.ev === 'delete-comment') st.comments.splice(e.i, 1);
          if (e.ev === 'request') st.request = e.to;
          if (e.ev === 'unsend') st.dm1.splice(e.i, 1);
          if (e.ev === 'delete-story') st.stories = st.stories.filter((s) => s !== e.id);
          return route.fulfill({ status: 200, body: 'ok' });
        }
        const path = url.pathname;
        if (path === '/') return html(home);
        if (path === '/p/own/') return html(ownPost());
        if (path === '/p/theirs/') return html(theirPost);
        if (path === '/direct/inbox/') return html(inbox);
        if (path === '/direct/requests/') return html(requests());
        if (path === '/direct/requests/hidden/') return html(page('<main><div role="navigation" aria-label="Thread list">Messages</div></main>', st.hiddenOpens ? '' : "history.replaceState(null,'','/direct/inbox/')"));
        if (path === '/api/graphql') {
          const body = url.search ? threadData([['A Stranger', 'buy this', 4, 'stranger']]) : inboxData;
          return route.fulfill({ status: 200, contentType: 'text/javascript', body });
        }
        const t = path.match(/^\/direct\/t\/(\d)\/$/);
        if (t) return html(thread(t[1]));
        if (path === '/stories/igtestuser/') {
          // The first story opens here, without its id in the address.
          return html(st.stories.length ? storyPage(st.stories[0]) : page('<main>no stories</main>', "location.replace('/')"));
        }
        const sv = path.match(/^\/stories\/igtestuser\/(\d+)\/$/);
        if (sv) return html(storyPage(sv[1]));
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

const own = 'https://www.instagram.com/p/own/';
const last = () => events.at(-1);

test('unlike touches only the post action bar, and says so when it was not liked', { skip }, async () => {
  assert.equal(await driver.unlikePost('acct', own), undefined);
  assert.deepEqual(events.filter((e) => e.ev === 'unlike' || e.ev === 'like'), [{ ev: 'unlike' }]);
  assert.equal(await driver.unlikePost('acct', own), 'was not liked');
  assert.equal(events.filter((e) => e.ev === 'unlike' || e.ev === 'like').length, 1);
  // Liking presses the post's heart, not a comment's heart that comes first on the page.
  // A /reel/ link leads to a feed of other people's reels (404 here), so the same post is opened as /p/.
  await driver.likePost('acct', 'https://www.instagram.com/reel/own/');
  assert.equal(last()?.ev, 'like');
  assert.ok(!events.some((e) => e.ev === 'comment-heart'));
});

test('undo repost clicks the last icon when there are two, never when there is one', { skip }, async () => {
  assert.equal(await driver.undoRepost('acct', own), undefined);
  assert.deepEqual(events.filter((e) => e.ev === 'unrepost'), [{ ev: 'unrepost' }]);
  assert.equal(await driver.undoRepost('acct', own), 'was not reposted');
  assert.equal(events.filter((e) => e.ev === 'unrepost').length, 1);
});

test('delete_comment removes only the owner\'s newest comment with that exact text', { skip }, async () => {
  await driver.deleteComment('acct', own, 'hello');
  assert.deepEqual(events.filter((e) => e.ev === 'delete-comment'), [{ ev: 'delete-comment', i: 2 }]);
  assert.deepEqual(st.comments.map((c) => c.author), ['igtestuser', 'bob']);
  await assert.rejects(driver.deleteComment('acct', own, 'not there'), /could not find a comment by this account/);
  await assert.rejects(driver.deleteComment('acct', own, 'Reply'), /could not find a comment by this account/);
  await driver.deleteComment('acct', own, 'hello');
  await assert.rejects(driver.deleteComment('acct', own, 'hello'), /could not find a comment by this account/); // bob's stays
  assert.deepEqual(st.comments.map((c) => c.author), ['bob']);
});

test('edit_caption clears the old caption, types the new one, presses Done, and verifies', { skip }, async () => {
  await driver.editCaption('acct', own, 'brand new caption');
  assert.deepEqual(events.filter((e) => e.ev === 'caption'), [{ ev: 'caption', text: 'brand new caption' }]);
});

test('delete and edit refuse a post whose menu has no Delete or Edit', { skip }, async () => {
  await assert.rejects(driver.deletePost('acct', 'https://www.instagram.com/p/theirs/'), /no Delete option.*nothing was changed/);
  await assert.rejects(driver.editCaption('acct', 'https://www.instagram.com/p/theirs/', 'x'), /no Edit option.*nothing was changed/);
  assert.ok(!events.some((e) => e.ev === 'delete-post'));
});

test('read_inbox lists conversations only and opens none; read_thread finds the exact username', { skip }, async () => {
  assert.deepEqual(await driver.readInbox('acct', 10, 'inbox'), [
    { name: 'Jack Wilber', username: 'jackw', preview: 'hey', unread: true },
    { name: 'Dana Smith', username: 'dana', preview: 'hello there', unread: false },
    // Same display name: told apart by the preview. A group has no username.
    { name: 'Sam', username: 'sam.a', preview: 'one', unread: false },
    { name: 'Sam', username: 'sam.b', preview: 'two', unread: false },
    { name: 'The Group', preview: 'hi all', unread: false },
  ]);
  // A long incoming message passes the middle of the page but is still theirs.
  assert.deepEqual(await driver.readThread('acct', 'dana', 10), [{ from: 'them', text: LONG }, { from: 'me', text: 'ok' }]);
  assert.equal((await driver.readThread('acct', 'jackw', 10)).length, 4);
  await assert.rejects(driver.readThread('acct', 'nobody', 10), /no exact search result for that username/);
});

test('message requests are listed and read; a reply is refused until the request is accepted', { skip }, async () => {
  assert.deepEqual(await driver.readInbox('acct', 10, 'requests'), [
    { name: 'A Stranger', username: 'stranger', preview: 'buy this', unread: true },
  ]);
  // Pictures come along from Instagram's own hosts only; a small one is an emoji, not a picture.
  assert.deepEqual(await driver.readThread('acct', 'stranger', 10), [
    { from: 'them', text: 'buy this' },
    { from: 'them', text: '', media: [{ kind: 'image', data: { bytes: Buffer.from('CAT'), type: 'image/jpeg' } }] },
    { from: 'them', text: '', media: [{ kind: 'image' }] },
    { from: 'them', text: 'a post', media: [{ kind: 'post', link: 'https://www.instagram.com/p/abc/' }] },
    { from: 'me', text: '', media: [{ kind: 'other' }] },
  ]);
  await assert.rejects(driver.sendDm('acct', 'stranger', 'hi'), /have not accepted.*Nothing was sent/);
  // A folder that did not open is an error, never an empty or wrong list.
  await assert.rejects(driver.readInbox('acct', 10, 'hidden_requests'), /did not open that folder/);
});

test('a request is deleted or accepted only while it waits, and never touches an open chat', { skip }, async () => {
  st.hiddenOpens = true;
  await driver.deleteRequest('acct', 'stranger');
  assert.equal(st.request, 'deleted');
  st.request = 'waiting';
  assert.equal(await driver.acceptRequest('acct', '@Stranger'), undefined);
  assert.equal(st.request, 'accepted');
  assert.match((await driver.acceptRequest('acct', 'stranger')) ?? '', /already open/);
  await assert.rejects(driver.deleteRequest('acct', 'stranger'), /not a waiting request; nothing was changed/);
  assert.equal(events.filter((e) => e.ev === 'request').length, 2);
});

test('send_dm confirms the message shows, and never claims a refused message or picture was sent', { skip }, async () => {
  const picture = join(dataDir, 'x.jpg');
  writeFileSync(picture, 'x');
  assert.equal(await driver.sendDm('acct', 'jackw', 'hi  there'), undefined);
  assert.equal(await driver.sendDm('acct', 'jackw', 'look', picture), 'text and picture sent');
  assert.equal(await driver.sendDm('acct', 'jackw', undefined, picture), 'picture sent');
  await assert.rejects(driver.sendDm('acct', 'dana', undefined, picture), /picture was NOT sent .*accepts the chat/);
  assert.match((await driver.sendDm('acct', 'dana', 'look', picture)) ?? '', /^text sent; picture NOT sent .*accepts the chat/);
  await assert.rejects(driver.sendDm('acct', 'jackw', 'refuse me'), /refused the message/);
  await assert.rejects(driver.sendDm('acct', 'jackw', 'vanish'), /does not show in the conversation/);
});

test('unsend_dm unsends only the owner\'s message with that text', { skip }, async () => {
  await driver.unsendDm('acct', 'jackw', 'bye');
  assert.deepEqual(events.filter((e) => e.ev === 'unsend'), [{ ev: 'unsend', i: 2 }]);
  assert.deepEqual(st.dm1.map((m) => m.from), ['them', 'me', 'them']);
  await assert.rejects(driver.unsendDm('acct', 'jackw', 'bye'), /could not find a message from this account/); // theirs stays
});

test('delete_story latest walks to the last story with Next and deletes only that one', { skip }, async () => {
  assert.equal(await driver.deleteStory('acct', 'latest'), 1);
  assert.deepEqual(events.filter((e) => e.ev === 'delete-story'), [{ ev: 'delete-story', id: '333' }]);
  assert.deepEqual(st.stories, ['111', '222']);
});

test('delete_story all repeats until none remain', { skip }, async () => {
  assert.equal(await driver.deleteStory('acct', 'all'), 2);
  assert.deepEqual(st.stories, []);
  assert.equal(await driver.deleteStory('acct', 'all'), 0);
  await assert.rejects(driver.deleteStory('acct', 'latest'), /no story to delete/);
});

test('delete_post confirms, then verifies the post page is gone', { skip }, async () => {
  await driver.deletePost('acct', own);
  assert.deepEqual(events.filter((e) => e.ev === 'delete-post'), [{ ev: 'delete-post' }]);
});

test('repost count rules are unchanged: no icons means not_supported', { skip }, async () => {
  await assert.rejects(driver.repost('acct', 'https://www.instagram.com/p/theirs/'), NotSupported);
});
