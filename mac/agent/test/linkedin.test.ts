// Runs the LinkedIn steps in headless Chrome against a mock linkedin.com with the structure read live on 2026-12-13.
// This proves the order of steps and every refusal. It does not prove LinkedIn's pages still look like this.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Blocked, NeedsLogin, NotSupported, WrongAccount, type LiDriver } from '../src/driver.ts';

const haveChrome = existsSync('/Applications/Google Chrome.app');
const skip = haveChrome ? false : 'Google Chrome is not installed';
const dataDir = mkdtempSync(join(tmpdir(), 'sb-linkedin-test-'));
process.env.SWITCHBOARD_DATA = dataDir;
const img = join(dataDir, 'a.png');
writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'));

const DANA = 'ACoAADanaDanaDanaDanaDana';
const POST = 'https://www.linkedin.com/feed/update/urn:li:share:7480736216980582400/';

interface World {
  me: string;
  events: string[];
  sent: string[];
  received: string[];
  chat: [from: 'me' | 'them', text: string][];
  comments: [who: string, text: string][];
  liked: boolean;
  deleted: boolean;
  notes: number;
  quirk: string;
}
let w: World;
let li: LiDriver;

const page = (body: string, script = '') => `<!doctype html><html><body>${body}<script>
const $=(i)=>document.getElementById(i); const act=(o)=>fetch('/__act',{method:'POST',body:JSON.stringify(o)});
${script}</script></body></html>`;

const profile = (name: string) => page(`<main><section><section><div>cover</div></section>
  <section><h2>${name}</h2>${w.quirk === 'stranger' ? '' : `<a href="/messaging/compose/?profileUrn=urn%3Ali%3Afsd_profile%3A${DANA}&recipient=${DANA}">Message</a>`}</section></section>
  <aside><section><h2>Someone Else</h2><a href="/messaging/compose/?recipient=ACoAAOtherOtherOtherOther">Message</a></section></aside></main>`);

const inbox = () => page(`<main><ul>
  <li><label aria-label="Select conversation with Dana Lee"></label><h3>Dana Lee</h3><time>Dec 12</time><p class="msg-conversation-card__message-snippet--unread message-snippet">Dana: hello</p></li>
  <li><label aria-label="Select conversation with Sam Roe"></label><h3>Sam Roe</h3><time>Dec 1</time><p class="msg-conversation-card__message-snippet">You: ok</p></li>
  <li><label aria-label="Select conversation with Dana, Sam"></label><h3>Dana, Sam</h3><time>Nov 1</time><p class="msg-conversation-card__message-snippet">hi all</p></li></ul></main>`,
  `fetch('/voyager/api/voyagerMessagingGraphQL/graphql')`);

const chat = (id: string) => page(`<main><a class="msg-thread__link-to-profile" href="/in/${w.quirk === 'wrongchat' ? 'ACoAAWrongWrongWrongWrong' : id}">Dana Lee</a>
  <ul id="list">${w.chat.map(([f, t]) => `<li><div class="msg-s-event-listitem ${f === 'them' ? 'msg-s-event-listitem--other' : ''}"><p class="msg-s-event-listitem__body">${t}</p></div></li>`).join('')}</ul>
  <form onsubmit="return false">${w.quirk === 'inmail' ? '<input name="subject" placeholder="Subject (optional)">' : ''}
  <div class="msg-form__contenteditable" role="textbox" contenteditable="true" id="box" style="min-height:20px">${w.quirk === 'draft' ? 'half a thought' : ''}</div>
  <input type="file" class="msg-form__attachment-upload-input" accept="image/*" id="pic"><input type="file" class="msg-form__attachment-upload-input">
  <button class="msg-form__send-button" type="submit" id="send" disabled>Send</button></form></main>`, `
$('box').oninput=()=>{$('send').disabled=!$('box').innerText.trim()}; $('pic').onchange=()=>{window.file=1;$('send').disabled=false};
$('send').onclick=()=>{const t=$('box').innerText;act({ev:'dm',text:t,file:!!window.file});$('box').innerText='';
  if('${w.quirk}'==='lost')return; $('list').insertAdjacentHTML('beforeend','<li><div class="msg-s-event-listitem"><p class="msg-s-event-listitem__body"></p></div></li>');$('list').lastChild.querySelector('p').innerText=t};`);

const invite = (name: string) =>
  w.quirk === 'connected' ? page('<main>Nothing here</main>') : page(`<main></main>
  <div role="dialog"><div contenteditable="true">a minimised chat</div><button>Send</button></div>
  <div role="dialog" id="d"><button aria-label="Dismiss">x</button><h2>Add a note to your invitation?</h2>
  <div id="one"><button aria-label="Add a note" id="add">Add a note</button><button aria-label="Send without a note" id="plain">Send without a note</button></div>
  <div id="two" style="display:none">${w.notes ? `<p>${w.notes} personalized invitations remaining for this month.</p><textarea id="t"></textarea><p>0/200</p>` : ''}<a href="/premium/">Reactivate Premium</a>
  <button aria-label="Cancel adding a note">Cancel</button><button aria-label="Send invitation" id="go" disabled>Send</button></div></div>`, `
const done=(note)=>act({ev:'invite',name:'${name}',note}).then(()=>{$('d').innerHTML='${w.quirk === 'weekly' ? 'You’ve reached the weekly invitation limit' : ''}';if('${w.quirk}'!=='weekly')$('d').remove()});
$('add').onclick=()=>{$('one').style.display='none';$('two').style.display='block'}; $('plain').onclick=()=>done('');
if($('t'))$('t').oninput=()=>{$('go').disabled=false}; $('go').onclick=()=>done($('t').value);`);

const invites = (names: string[], verb: string) => page(`<main><h1>Manage invitations</h1>
  ${verb === 'Accept' ? '<div><a href="/in/jan/">Jan</a> invited you to <a href="/newsletters/x-1/">News</a><button aria-label="Accept invitation for News">Accept</button></div>' : ''}
  ${names.map((n) => `<div><a href="/in/${n}/">${n}</a><p>I liked your talk</p>${verb === 'Accept' ? `<button>Ignore</button><button aria-label="Accept ${n}’s invitation" data-n="${n}">Accept</button>` : `<a href="#" aria-label="Withdraw invitation sent to ${n}" data-n="${n}">Withdraw</a>`}</div>`).join('')}
  <div role="dialog" id="q" style="display:none"><button id="yes">Withdraw</button></div></main>`, `
document.querySelectorAll('[data-n]').forEach(b=>b.onclick=(e)=>{e.preventDefault();const n=b.dataset.n;
  if('${verb}'==='Accept')act({ev:'accept',name:n}); else{$('q').style.display='block';$('yes').onclick=()=>act({ev:'withdraw',name:n}).then(()=>{$('q').style.display='none'})}});`);

const post = () => w.deleted ? page('<main>This post cannot be displayed</main>') : page(`<main>
  <button aria-label="Open control menu for post by Jane" id="menu" aria-expanded="false">…</button>
  <button aria-label="Reaction button state: ${w.liked ? 'Like' : 'no reaction'}" id="like">1</button><button aria-label="Comment">Comment</button><button aria-label="Repost" id="rp" aria-expanded="false">2</button>
  <div id="pop" style="display:none"></div>
  <div><div><div role="textbox" contenteditable="true" aria-label="Text editor for creating comment" id="cb" style="min-height:20px"></div></div><button aria-label="Show Emoji Picker">e</button><button id="cs">Comment</button></div>
  <div id="cl">${w.comments.map(([a, t], i) => `<div id="replaceableComment_urn:li:comment:(share:1,${i})"><a href="https://www.linkedin.com/in/${a}/">${a}</a><button aria-label="View more options for ${a}’s comment." aria-expanded="false" data-c="${i}">…</button><span data-testid="expandable-text-box">${t}</span><svg aria-label="Reaction button state: no reaction"></svg></div>`).join('')}</div>
  <div role="dialog" id="q" style="display:none"><button id="yes">Delete</button></div>
  <dialog id="share"><div role="button">Post to Anyone</div><div role="textbox" contenteditable="true" id="ed" style="min-height:20px"></div><button id="pb">Repost</button></dialog><div role="alert" id="toast"></div></main>`, `
$('like').onclick=()=>act({ev:'like'}).then(()=>{const on=/no reaction/.test($('like').getAttribute('aria-label'));$('like').setAttribute('aria-label','Reaction button state: '+(on?'Like':'no reaction'))});
$('cs').onclick=()=>{const t=$('cb').innerText;act({ev:'comment',text:t}).then(()=>location.reload())};
const ask=(o)=>{$('q').style.display='block';$('yes').onclick=()=>act(o).then(()=>{$('q').style.display='none'})};
const opened=(b)=>b.setAttribute('aria-expanded','true');
$('menu').onclick=()=>{opened($('menu'));$('pop').style.display='block';$('pop').innerHTML='<div role="menuitem">Save</div>'+('${w.quirk}'==='notmine'?'':'<div role="menuitem" id="dp">Delete post</div>');if($('dp'))$('dp').onclick=()=>ask({ev:'delete-post'})};
document.querySelectorAll('[data-c]').forEach(b=>b.onclick=()=>{opened(b);$('pop').style.display='block';$('pop').innerHTML='<div role="button">Edit</div><div role="button" id="dc">Delete</div>';$('dc').onclick=()=>ask({ev:'delete-comment',i:+b.dataset.c})});
const ok=()=>{$('toast').innerHTML='Repost successful. <a href="/feed/update/urn:li:share:7480736216980582499/">View repost</a>'};
// The first click opens nothing, as on LinkedIn when the page still scrolls.
let early=true; $('rp').onclick=()=>{if(early)return early=false;opened($('rp'));$('pop').style.display='block';$('pop').innerHTML='<div role="button" id="r1">Repost with thoughts</div><div role="button" id="r2">Repost instantly</div>';
  $('r1').onclick=()=>{$('pop').style.display='none';$('share').showModal()};$('r2').onclick=()=>act({ev:'repost',text:''}).then(ok)};
$('pb').onclick=()=>act({ev:'repost',text:$('ed').innerText}).then(()=>{$('share').close();ok()});`);

const feed = () => page(`<main><div role="button" id="start">Start a post</div></main>
  <dialog id="share"><button aria-label="Dismiss">x</button><div role="button">${w.quirk === 'audience' ? 'Post to Connections only' : 'Post to Anyone'}</div>
  <div role="textbox" contenteditable="true" id="ed" style="min-height:20px"></div><button aria-label="Media" id="m">m</button><button id="pb" disabled>Post</button></dialog>
  <dialog id="edit"><button id="next">Next</button></dialog><input type="file" id="f" multiple style="display:none"><div role="alert" id="toast"></div>`, `
$('start').onclick=()=>$('share').showModal(); $('m').onclick=()=>$('f').click(); let n=0;
$('f').onchange=()=>{n=$('f').files.length;$('edit').showModal()}; $('next').onclick=()=>{$('edit').close();$('pb').disabled=false};
$('ed').oninput=()=>{$('pb').disabled=false};
$('pb').onclick=()=>act({ev:'post',text:$('ed').innerText,n}).then(()=>{$('share').close();if('${w.quirk}'!=='silent')$('toast').innerHTML='Post successful. <a href="/feed/update/urn%3Ali%3Ashare%3A7480736216980582411/">View post</a>'});`);

const search = () => page(`<main><a href="/in/Dana-Lee/"><p>Dana Lee</p><p>• 2nd</p><p>Nurse at IU Health</p><p>Chicago</p><p>Connect</p></a>
  <a href="/in/tom/">Tom Hagerman is a mutual connection</a><a href="/in/dana-l/">Dana Lee • 3rd+<br>Student<br>Boston</a></main>`);

const people = { included: [{ hostIdentityUrn: `urn:li:fsd_profile:${DANA}`, participantType: { member: { firstName: { text: 'Dana' }, lastName: { text: 'Lee' } } } },
  ...['ACoAASamOneSamOneSamOne', 'ACoAASamTwoSamTwoSamTwo'].map((i) => ({ hostIdentityUrn: `urn:li:fsd_profile:${i}`, participantType: { member: { firstName: { text: 'Sam' }, lastName: { text: 'Roe' } } } }))] };

before(async () => {
  if (!haveChrome) return;
  const { createLinkedInDriver } = await import('../src/linkedin.ts');
  li = createLinkedInDriver({
    fast: true,
    headless: true,
    onContext: async (ctx) => {
      await ctx.addCookies([{ name: 'li_at', value: 'x', url: 'https://www.linkedin.com' }]);
      await ctx.route('https://www.linkedin.com/**', async (route) => {
        const url = new URL(route.request().url());
        const path = decodeURIComponent(url.pathname);
        const html = (b: string) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: b });
        // Not a 302: Playwright does not intercept where that leads, so it would reach the real linkedin.com.
        const go = (to: string) => html(`<script>location.replace('${to}')</script>`);
        if (path === '/__act') {
          const e = JSON.parse(route.request().postData() ?? '{}');
          w.events.push(Object.values(e).join('|'));
          if (e.ev === 'dm' && w.quirk !== 'lost') w.chat.push(['me', e.text]);
          if (e.ev === 'invite' && !['weekly', 'vanish'].includes(w.quirk)) w.sent.push(e.name);
          if (e.ev === 'withdraw') w.sent = w.sent.filter((n) => n !== e.name);
          if (e.ev === 'accept') w.received = w.received.filter((n) => n !== e.name);
          if (e.ev === 'like') w.liked = !w.liked;
          if (e.ev === 'comment' && w.quirk !== 'lost') w.comments.push([w.me, e.text]);
          if (e.ev === 'delete-comment') w.comments.splice(e.i, 1);
          if (e.ev === 'delete-post') w.deleted = true;
          return route.fulfill({ status: 200, body: 'ok' });
        }
        if (w.quirk === 'checkpoint' && path !== '/checkpoint/challenge/x') return go('/checkpoint/challenge/x');
        if (w.quirk === 'signedout' && path !== '/login') return go('/login');
        if (path === '/in/me/') return go(`/in/${w.me}/`);
        if (path === `/in/${DANA}/` || path === '/in/old-dana/') return go('/in/dana-lee/');
        if (path.startsWith('/in/')) return html(profile('Dana Lee'));
        if (path.startsWith('/voyager/')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(people) });
        if (path === '/messaging/compose/') return html(url.searchParams.has('recipient') ? chat(url.searchParams.get('recipient')!) : inbox());
        if (path === '/preload/custom-invite/') return html(invite(url.searchParams.get('vanityName')!));
        if (w.quirk === 'unloaded' && w.events.length && path.includes('/invitation-manager/')) return html(page('<main></main>'));
        if (w.quirk === 'slowlist' && w.events.length && path.includes('/invitation-manager/')) {
          w.quirk = '';
          return html(page('<main></main>'));
        }
        if (path.endsWith('/sent/')) return html(invites(w.sent, 'Withdraw'));
        if (path.endsWith('/received/')) return html(invites(w.received, 'Accept'));
        if (path === '/search/results/people/') return html(search());
        if (path === '/feed/') return html(feed());
        if (path.startsWith('/feed/update/')) return html(post());
        return html(page('<main></main>'));
      });
    },
  });
});

beforeEach(() => {
  w = { me: 'jane', events: [], sent: ['old-one'], received: ['zach', 'dana-lee'], chat: [['them', 'hello'], ['me', 'hey']], comments: [['tom', 'Nice'], ['jane', 'Nice']], liked: false, deleted: false, notes: 3, quirk: '' };
  li?.expectOwner('acct', 'jane');
});
after(async () => {
  await li?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const fails = async (quirk: string, run: () => Promise<unknown>, why: RegExp | (new (m?: string) => Error), events: string[] = []) => {
  w.quirk = quirk;
  await assert.rejects(run(), why);
  assert.deepEqual(w.events, events, quirk);
};

test('finds people with how close they are, and skips mutual-connection links', { skip }, async () => {
  assert.deepEqual(await li.findPeople('acct', 'dana lee', 10), [
    { name: 'Dana Lee', username: 'dana-lee', degree: '2nd', headline: 'Nurse at IU Health', place: 'Chicago' },
    { name: 'Dana Lee', username: 'dana-l', degree: '3rd+', headline: 'Student', place: 'Boston' },
  ]);
});

test('the inbox gives a username only when the name is one person', { skip }, async () => {
  const rows = await li.readInbox('acct', 20);
  assert.deepEqual(rows[0], { name: 'Dana Lee', username: DANA, preview: 'Dana: hello', when: 'Dec 12', unread: true });
  assert.deepEqual(rows.map((r) => [r.username, r.unread]), [[DANA, true], [undefined, false], [undefined, false]]);
});

test('reads a chat by username or by id', { skip }, async () => {
  const want = [{ from: 'them', text: 'hello' }, { from: 'me', text: 'hey' }];
  assert.deepEqual(await li.readThread('acct', 'dana-lee', 30), want);
  assert.deepEqual(await li.readThread('acct', DANA, 30), want);
});

test('sends a message, also one it sent before, and one with a picture', { skip }, async () => {
  await li.sendDm('acct', 'dana-lee', 'hey');
  await li.sendDm('acct', DANA, 'two\nlines', img);
  assert.deepEqual(w.events, ['dm|hey|false', 'dm|two\nlines|true']);
});

test('a message is not sent to a stranger, as InMail, into another chat or over a draft', { skip }, async () => {
  const send = () => li.sendDm('acct', 'dana-lee', 'hi');
  await fails('stranger', send, NotSupported);
  await fails('inmail', send, /InMail; nothing was sent/);
  await fails('wrongchat', send, /could not confirm the open chat/);
  await fails('draft', send, /unsent draft; nothing was sent/);
  await fails('lost', send, /may or may not have gone out, so it was not retried/, ['dm|hi|false']);
});

test('a list of invitations that does not load proves nothing', { skip }, async () => {
  await fails('unloaded', () => li.withdrawInvite('acct', 'old-one'), /did not load; the invitation may or may not/, ['withdraw|old-one']);
  w.events = [];
  await fails('unloaded', () => li.acceptInvite('acct', 'zach'), /did not load; the invitation may or may not/, ['accept|zach']);
});

test('invites with a note, without one, and by id', { skip }, async () => {
  assert.equal(await li.connect('acct', 'dana-lee', 'We met at IU'), '2 personal notes left this month');
  assert.equal(await li.connect('acct', 'sam'), undefined);
  w.sent = [];
  await li.connect('acct', DANA);
  w.sent = [];
  await li.connect('acct', 'old-dana', 'Hi');
  assert.deepEqual(w.events, ['invite|dana-lee|We met at IU', 'invite|sam|', 'invite|dana-lee|', 'invite|dana-lee|Hi']);
});

test('an invitation that cannot go as asked is refused, and one that does not show is not called sent', { skip }, async () => {
  w.notes = 0;
  await fails('', () => li.connect('acct', 'sam', 'hi'), /no personal notes are left/);
  w.notes = 3;
  await fails('', () => li.connect('acct', 'sam', 'x'.repeat(201)), /201 characters and this account allows 200/);
  await fails('connected', () => li.connect('acct', 'sam'), NotSupported);
  await fails('weekly', () => li.connect('acct', 'sam'), Blocked, ['invite|sam|']);
  w.events = [];
  await fails('vanish', () => li.connect('acct', 'sam'), /not in the list of sent ones/, ['invite|sam|']);
});

test('an invitation is confirmed even when the sent list loads only the second time', { skip }, async () => {
  w.quirk = 'slowlist';
  await li.connect('acct', 'sam', 'Hi');
  assert.deepEqual(w.events, ['invite|sam|Hi']);
});

test('lists the invitations sent and still waiting', { skip }, async () => {
  w.sent = ['amy', 'bo'];
  assert.deepEqual((await li.readInvites('acct', 20, true)).map((i) => [i.username, i.about]), [['amy', 'amy · I liked your talk'], ['bo', 'bo · I liked your talk']]);
  assert.deepEqual(w.events, []);
});

test('withdraws, lists and accepts only the named person', { skip }, async () => {
  await li.withdrawInvite('acct', 'old-one');
  assert.deepEqual((await li.readInvites('acct', 20)).map((i) => [i.username, i.about]), [['zach', 'zach · I liked your talk'], ['dana-lee', 'dana-lee · I liked your talk']]);
  await li.acceptInvite('acct', 'dana-lee');
  assert.deepEqual(w.events, ['withdraw|old-one', 'accept|dana-lee']);
  await fails('', () => li.acceptInvite('acct', 'nobody'), /no waiting invitation/, ['withdraw|old-one', 'accept|dana-lee']);
});

test('posts text and pictures and returns the link', { skip }, async () => {
  const url = 'https://www.linkedin.com/feed/update/urn:li:share:7480736216980582411/';
  assert.equal(await li.post('acct', 'Hello\nworld', []), url);
  assert.equal(await li.post('acct', 'Look', [img, img]), url);
  assert.deepEqual(w.events, ['post|Hello\nworld|0', 'post|Look|2']);
});

test('does not post to a smaller audience, and says when LinkedIn confirmed nothing', { skip }, async () => {
  await fails('audience', () => li.post('acct', 'x', []), /smaller audience/);
  await fails('silent', () => li.post('acct', 'x', []), /no confirmation; it may or may not/, ['post|x|0']);
});

test('comments, and deletes only its own comment with that text', { skip }, async () => {
  await li.comment('acct', POST, 'Great');
  await li.deleteComment('acct', POST, 'Nice');
  assert.deepEqual(w.events, ['comment|Great', 'delete-comment|1']);
  assert.deepEqual(w.comments, [['tom', 'Nice'], ['jane', 'Great']]);
  await fails('', () => li.deleteComment('acct', POST, 'Nice'), /no comment of this account/, w.events);
});

test('likes once, and takes it back', { skip }, async () => {
  assert.equal(await li.setLike('acct', POST, true), undefined);
  assert.equal(await li.setLike('acct', POST, true), 'already had a reaction');
  assert.equal(await li.setLike('acct', POST, false), undefined);
  assert.deepEqual(w.events, ['like', 'like']);
});

test('reposts as it is or with a text, and deletes only an own post', { skip }, async () => {
  assert.match((await li.repost('acct', POST)) ?? '', /7480736216980582499/);
  await li.repost('acct', POST, 'Read this');
  await fails('notmine', () => li.deletePost('acct', POST), /probably not the account's own/, ['repost|', 'repost|Read this']);
  w.quirk = '';
  await li.deletePost('acct', POST);
  assert.equal(w.deleted, true);
});

test('does nothing when another person is signed in, nobody is, or LinkedIn wants a check', { skip }, async () => {
  const like = () => li.setLike('acct', POST, true);
  await li.close();
  w.me = 'mallory';
  await fails('', like, WrongAccount);
  w.me = 'jane';
  await fails('signedout', like, NeedsLogin);
  await fails('checkpoint', like, Blocked);
});
