// Server-rendered HTML. `html` escapes every interpolated value, so page content can't inject markup.
import { html, raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import type { Guide, Section } from './guides.ts';

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

const CSS = `
:root { color-scheme: light dark;
  --bg:#fbfbfc; --side:#f4f4f6; --panel:#ffffff; --hover:#f3f3f5; --line:#e6e6ea; --line-strong:#d6d6dc;
  --fg:#1b1b1f; --muted:#6b6f76; --faint:#9ca0a8;
  --accent:#5e6ad2; --accent-hover:#6b76d9; --on-accent:#ffffff;
  --ok:#2f9e6b; --bad:#d64545; --bad-soft:rgba(214,69,69,.08); --ok-soft:rgba(47,158,107,.08);
  --shadow:0 8px 28px rgba(0,0,0,.12), 0 0 0 1px var(--line); }
@media (prefers-color-scheme: dark) { :root {
  --bg:#0f1011; --side:#0b0c0d; --panel:#151618; --hover:#1c1d20; --line:#232428; --line-strong:#2e3035;
  --fg:#f7f8f8; --muted:#8a8f98; --faint:#5f636b;
  --accent:#5e6ad2; --accent-hover:#6e79d6; --on-accent:#ffffff;
  --ok:#4cb782; --bad:#eb5757; --bad-soft:rgba(235,87,87,.1); --ok-soft:rgba(76,183,130,.1);
  --shadow:0 12px 32px rgba(0,0,0,.5), 0 0 0 1px var(--line-strong); } }
* { box-sizing:border-box; }
html, body { margin:0; background:var(--bg); color:var(--fg); }
body { font:14px/1.5 "Inter var", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; -webkit-font-smoothing:antialiased; letter-spacing:-0.006em; }
a { color:inherit; }
code, pre { font-family: ui-monospace, "SF Mono", Menlo, monospace; }
code { font-size:12.5px; background:var(--hover); border:1px solid var(--line); padding:0 5px; border-radius:4px; overflow-wrap:anywhere; }
pre { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:12px 14px; overflow-x:auto; font-size:12.5px; line-height:1.55; margin:10px 0 0; }
pre code { background:none; border:0; padding:0; }
h1 { font-size:20px; font-weight:600; letter-spacing:-0.015em; margin:0; }
h2 { font-size:13px; font-weight:500; color:var(--muted); margin:0; }
:focus-visible { outline:2px solid var(--accent); outline-offset:2px; border-radius:5px; }

/* Shell: a sidebar and the page. */
.shell { display:grid; grid-template-columns:220px 1fr; min-height:100vh; }
aside { background:var(--side); border-right:1px solid var(--line); padding:14px 10px; display:flex; flex-direction:column; gap:2px; position:sticky; top:0; height:100vh; }
.brand { display:flex; align-items:center; gap:9px; font-weight:600; font-size:14px; padding:6px 8px 16px; }
.mark { width:20px; height:20px; border-radius:6px; background:linear-gradient(135deg, #7c87e8, #4f5bc4); display:grid; place-items:center; flex:none; }
.mark::after { content:""; width:8px; height:8px; border-radius:2px; background:#fff; opacity:.92; }
aside nav a { display:flex; align-items:center; gap:9px; padding:6px 8px; border-radius:6px; color:var(--muted); text-decoration:none; font-size:13.5px; font-weight:500; }
aside nav a:hover { background:var(--hover); color:var(--fg); }
aside nav a[aria-current] { background:var(--hover); color:var(--fg); }
aside nav svg { width:15px; height:15px; flex:none; }
aside form { margin-top:auto; }
aside form button { width:100%; justify-content:flex-start; }
.page { padding:40px 48px 80px; max-width:820px; width:100%; margin:0 auto; }
.page-head { display:flex; align-items:baseline; gap:12px; margin-bottom:24px; flex-wrap:wrap; }
.page-head p { margin:0; color:var(--muted); font-size:13px; }
@media (max-width: 760px) {
  .shell { grid-template-columns:1fr; }
  aside { position:static; height:auto; flex-direction:row; align-items:center; padding:10px 16px; border-right:0; border-bottom:1px solid var(--line); }
  .brand { padding:0; margin-right:auto; }
  aside nav { display:flex; } aside form { margin:0; } aside form button { width:auto; }
  .page { padding:24px 16px 64px; }
}

/* Standalone pages: sign-in, consent, messages. */
.solo { max-width:400px; margin:12vh auto 0; padding:0 16px; }
.solo .brand { justify-content:center; padding:0 0 22px; font-size:15px; }
.solo h1 { font-size:18px; text-align:center; margin-bottom:6px; }
.solo .sub { text-align:center; color:var(--muted); font-size:13px; margin:0 0 20px; }
.solo .panel { padding:20px; display:grid; gap:12px; }
.solo .panel p { margin:0; }
.solo form { display:grid; gap:10px; }
.solo .pair { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
.solo button { justify-content:center; }

/* Panels and rows. */
.panel { background:var(--panel); border:1px solid var(--line); border-radius:10px; }
.group { margin-bottom:28px; }
.group-head { display:flex; align-items:center; gap:10px; margin:0 0 8px; padding:0 2px; }
.group-head h2 { color:var(--fg); font-size:13.5px; font-weight:600; }
.group-head .count { color:var(--faint); font-size:13px; }
.group-head .guide-link { margin-left:auto; color:var(--muted); font-size:12.5px; text-decoration:none; }
.group-head .guide-link:hover { color:var(--fg); }
.logo { width:18px; height:18px; border-radius:5px; color:#fff; font-size:10.5px; font-weight:700; display:grid; place-items:center; flex:none; }
.row { display:flex; align-items:center; gap:12px; min-height:46px; padding:6px 8px 6px 14px; border-bottom:1px solid var(--line); }
.list > .row:hover { background:var(--hover); }
.list > .row:first-child { border-radius:10px 10px 0 0; }
.row .name { font-weight:500; font-size:13.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:40%; }
.row .sub { color:var(--muted); font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex:1; min-width:0; }
.status { display:inline-flex; align-items:center; gap:6px; color:var(--muted); font-size:12.5px; white-space:nowrap; }
.status::before { content:""; width:7px; height:7px; border-radius:50%; background:var(--ok); }
.status.bad { color:var(--bad); } .status.bad::before { background:var(--bad); }
.actions { display:flex; gap:2px; align-items:center; }
@media (hover:hover) { .list > .row .actions { opacity:0; transition:opacity .12s; } .list > .row:hover .actions, .list > .row:focus-within .actions, .list > .row .actions:has(details[open]), .list > .row .actions:has(a.btn), .list > .row .actions:has(button.primary) { opacity:1; } }
.empty { padding:14px; color:var(--faint); font-size:13px; border-bottom:1px solid var(--line); }
.add { padding:8px; display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.add form { display:flex; gap:6px; flex:1; flex-wrap:wrap; margin:0; }
.add input { flex:1; min-width:140px; background:transparent; border-color:var(--line); }
.add input:hover { border-color:var(--line-strong); }
.hint { color:var(--muted); font-size:12.5px; margin:0; padding:2px 6px 2px; width:100%; }
.hint a { color:var(--fg); }
.connector { display:flex; align-items:center; gap:12px; padding:10px 14px; margin-bottom:32px; flex-wrap:wrap; }
.connector span { color:var(--muted); font-size:13px; }
.connector code { flex:1; min-width:0; background:none; border:0; font-size:13px; padding:0; color:var(--fg); }
.flash { font-size:13px; padding:9px 12px; border-radius:8px; margin-bottom:20px; background:var(--ok-soft); color:var(--ok); }
.flash.bad { background:var(--bad-soft); color:var(--bad); }
.danger-zone { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 10px 10px 14px; flex-wrap:wrap; }
.danger-zone span { color:var(--muted); font-size:13px; }
.muted { color:var(--muted); font-size:13px; } .bad { color:var(--bad); } .ok { color:var(--ok); }

/* Menus. */
details.more { position:relative; }
details.more > summary { list-style:none; } details.more > summary::-webkit-details-marker { display:none; }
details.more[open] > .menu { position:absolute; right:0; top:calc(100% + 4px); z-index:5; background:var(--panel); border-radius:10px; padding:10px; width:min(290px, 85vw); box-shadow:var(--shadow); display:grid; gap:8px; }
.menu form { display:flex; gap:6px; margin:0; } .menu input { flex:1; min-width:0; }
.menu .danger { width:100%; }
details.sendas { position:relative; flex:1; min-width:0; }
details.sendas > summary { list-style:none; cursor:pointer; display:block; } details.sendas > summary::-webkit-details-marker { display:none; }
details.sendas > summary:hover { color:var(--fg); }
details.sendas[open] > .menu { position:absolute; left:0; top:calc(100% + 4px); z-index:5; background:var(--panel); border-radius:10px; padding:8px 10px; width:max-content; max-width:85vw; box-shadow:var(--shadow); display:grid; gap:4px; }
.sendas .menu-head { color:var(--faint); font-size:12px; }
.sendas .addr { font-size:13px; }
.chip { display:inline-block; padding:0 6px; border-radius:999px; background:var(--hover); color:var(--muted); font-size:11.5px; line-height:18px; }

/* Settings. */
.modes { display:grid; gap:2px; padding:6px; }
.modes label { display:flex; gap:10px; align-items:flex-start; padding:8px; border-radius:8px; cursor:pointer; }
.modes label:hover { background:var(--hover); }
.modes input { margin-top:3px; }
.modes b { display:block; font-weight:500; font-size:13.5px; } .modes span { color:var(--muted); font-size:13px; }
.approval { padding:12px 14px; border-bottom:1px solid var(--line); display:grid; gap:6px; }
.approval pre { white-space:pre-wrap; margin:0; font-size:12.5px; color:var(--muted); max-height:240px; overflow:auto; }
.approval .actions { display:flex; gap:8px; opacity:1; }
.limits form { padding:6px 14px 14px; display:grid; gap:10px; }
.limits table td, .limits table th { padding:4px 8px 4px 0; text-align:left; font-size:13px; }
.limits summary { list-style:none; cursor:pointer; } .limits summary::-webkit-details-marker { display:none; }
.limits .actions { display:flex; gap:8px; opacity:1; }
.num-in { font:inherit; font-size:13px; width:72px; height:28px; padding:0 6px; border:1px solid var(--line-strong); border-radius:6px; background:var(--bg); color:var(--fg); }
.secret { font-family:ui-monospace, monospace; user-select:all; word-break:break-all; padding:10px 14px; }

/* Controls. */
input[type=text], input[type=password] { font:inherit; font-size:13.5px; height:32px; padding:0 10px; border:1px solid var(--line-strong); border-radius:7px; background:var(--bg); color:var(--fg); min-width:0; transition:border-color .12s; }
input::placeholder { color:var(--faint); }
input:focus { outline:none; border-color:var(--accent); box-shadow:0 0 0 3px rgba(94,106,210,.18); }
button, summary.btn, a.btn { text-decoration:none; font:inherit; font-size:13px; font-weight:500; height:30px; display:inline-flex; align-items:center; gap:6px; padding:0 11px; border-radius:7px; border:1px solid var(--line-strong); background:var(--panel); color:var(--fg); cursor:pointer; white-space:nowrap; transition:background .12s, border-color .12s; }
button:hover, summary.btn:hover, a.btn:hover { background:var(--hover); }
button.primary { background:var(--accent); border-color:transparent; color:var(--on-accent); height:32px; }
button.primary:hover { background:var(--accent-hover); }
button.ghost, summary.btn.ghost { border-color:transparent; background:none; color:var(--muted); height:28px; padding:0 8px; }
button.ghost:hover, summary.btn.ghost:hover { background:var(--line); color:var(--fg); }
button.danger { color:var(--bad); }
button.danger:hover { background:var(--bad-soft); }

/* Tables. */
.table-wrap { overflow-x:auto; }
table { width:100%; border-collapse:collapse; font-size:13px; }
th, td { text-align:left; padding:9px 14px; border-bottom:1px solid var(--line); white-space:nowrap; }
tr:last-child td { border-bottom:0; }
th { color:var(--faint); font-weight:500; font-size:12px; }
td.num { color:var(--muted); font-variant-numeric:tabular-nums; }
.foot { color:var(--faint); font-size:12.5px; margin:10px 2px 0; }

/* Guides. */
.back { display:inline-flex; color:var(--muted); font-size:13px; text-decoration:none; margin-bottom:14px; }
.back:hover { color:var(--fg); }
.lead { color:var(--muted); font-size:14px; margin:6px 0 28px; max-width:640px; }
.guide { padding:18px 20px; margin-bottom:16px; }
.guide h3 { font-size:14px; font-weight:600; margin:0 0 14px; }
.guide ol { margin:0; padding:0; list-style:none; counter-reset:step; }
.guide ol > li { counter-increment:step; position:relative; padding-left:34px; margin-bottom:14px; }
.guide ol > li:last-child { margin-bottom:0; }
.guide ol > li::before { content:counter(step); position:absolute; left:0; top:1px; width:22px; height:22px; border-radius:50%; background:var(--hover); border:1px solid var(--line); color:var(--muted); font-size:11.5px; font-weight:600; display:grid; place-items:center; }
.guide ul { margin:0; padding-left:18px; } .guide ul li { margin-bottom:6px; color:var(--muted); }
.guide dl { margin:0; } .guide dt { font-weight:500; margin-top:14px; } .guide dt:first-child { margin-top:0; } .guide dd { margin:3px 0 0; color:var(--muted); }
.guide a { color:var(--accent); text-decoration:none; } .guide a:hover { text-decoration:underline; }
`;

/** A whole page. With `nav`, the page sits beside the admin sidebar; without it, it is a small centred card. */
export function layout(title: string, body: Html, nav?: Html) {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Switchboard</title>
<style>${raw(CSS)}</style>
</head>
<body>${
    nav
      ? html`<div class="shell">${nav}<main class="page">${body}</main></div>`
      : html`<main class="solo"><div class="brand"><span class="mark"></span>Switchboard</div>${body}</main>`
  }</body>
</html>`;
}

const ICONS = {
  settings: raw(
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 4.5h7M12 4.5h2M2 11.5h2M7 11.5h7"/><circle cx="10.5" cy="4.5" r="1.5"/><circle cx="5.5" cy="11.5" r="1.5"/></svg>',
  ),
  accounts: raw(
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2.5" width="12" height="11" rx="2.5"/><path d="M2 6.5h12"/></svg>',
  ),
  activity: raw(
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8h3l2-5 3 10 2-5h3"/></svg>',
  ),
};

export function adminNav(current: 'accounts' | 'activity' | 'settings', csrf: string) {
  const link = (href: string, name: string, key: typeof current) =>
    html`<a href="${href}" ${current === key ? raw('aria-current="page"') : ''}>${ICONS[key]}${name}</a>`;
  return html`<aside>
  <div class="brand"><span class="mark"></span>Switchboard</div>
  <nav>${link('/admin', 'Accounts', 'accounts')}${link('/admin/activity', 'Activity', 'activity')}${link('/admin/settings', 'Settings', 'settings')}</nav>
  <form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="${csrf}"><button class="ghost" type="submit">Sign out</button></form>
</aside>`;
}

export function loginPage(returnTo: string, error?: string) {
  return layout(
    'Sign in',
    html`<h1>Sign in</h1>
<p class="sub">Enter your admin password.</p>
<div class="panel"><form method="post" action="/admin/login">
  <input type="hidden" name="return_to" value="${returnTo}">
  <input type="password" name="password" placeholder="Admin password" aria-label="Admin password" autocomplete="current-password" required autofocus>
  <button class="primary" type="submit">Continue</button>
  ${error ? html`<p class="bad">${error}</p>` : ''}
</form></div>`,
  );
}

export function messagePage(title: string, message: string, status: 'ok' | 'bad' = 'bad') {
  return layout(
    title,
    html`<h1>${title}</h1><p class="sub ${status}">${message}</p><p class="sub"><a href="/admin">Back to Switchboard</a></p>`,
  );
}

/** Where the owner hands Claude a file that is too big for the chat. */
export function uploadPage(state: 'ready' | 'done' | 'expired') {
  if (state === 'done') return messagePage('File received', 'Go back to Claude and say it is there.', 'ok');
  if (state === 'expired') return messagePage('This link has expired', 'Ask Claude for a new one.');
  return layout(
    'Send a file',
    html`<h1>Send a file to Claude</h1>
<p class="sub">One file, up to 20 MB. It is deleted after a day.</p>
<div class="panel"><form method="post" enctype="multipart/form-data">
  <input type="file" name="file" aria-label="File" required>
  <button class="primary" type="submit">Send</button>
</form></div>`,
  );
}

export function consentPage(p: {
  csrf: string;
  clientName: string;
  redirectHost: string;
  loopback: boolean;
  params: Record<string, string>;
}) {
  return layout(
    'Allow access',
    html`<h1>Allow ${p.clientName} to use Switchboard?</h1>
<p class="sub">It will be able to call every Switchboard tool on every connected account.</p>
<div class="panel">
  <p class="muted">After you allow it, you'll be sent to <strong>${p.redirectHost}</strong>.</p>
  ${
    p.loopback
      ? html`<p class="bad">This app runs on your own computer (a localhost address). Only allow it if you just started this sign-in yourself, for example from Claude Code or the MCP Inspector.</p>`
      : ''
  }
  <form method="post" action="/authorize" class="pair">
    <input type="hidden" name="csrf" value="${p.csrf}">
    ${Object.entries(p.params).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}
    <button type="submit" name="decision" value="deny">Deny</button>
    <button class="primary" type="submit" name="decision" value="allow">Allow</button>
  </form>
</div>`,
  );
}

export function infoPage(title: string, body: Html) {
  return layout(title, html`<h1>${title}</h1><div class="panel guide" style="margin-top:16px">${body}</div>`);
}

const esc = (t: string) =>
  t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The guides' small Markdown subset: **bold**, `code` and [text](https://link). Escapes everything else. */
export function inlineMd(t: string) {
  return raw(
    esc(t)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>'),
  );
}

export function guidePage(appName: string, g: Guide, csrf: string, waiting: Html) {
  const section = (sec: Section) => html`<div class="panel guide"><h3>${sec.title}</h3><ol>
${sec.steps.map((st) => html`<li>${inlineMd(st.text)}${st.code ? html`<pre><code>${st.code}</code></pre>` : ''}</li>`)}
</ol></div>`;
  return layout(
    `${appName} setup`,
    html`${waiting}<a class="back" href="/admin">← Accounts</a>
<h1>Connect ${appName}</h1>
<p class="lead">${inlineMd(g.intro)}</p>
${g.once ? section(g.once) : ''}
${section(g.each)}
${g.notes?.length ? html`<div class="panel guide"><h3>Good to know</h3><ul>${g.notes.map((n) => html`<li>${inlineMd(n)}</li>`)}</ul></div>` : ''}
<div class="panel guide"><h3>If something goes wrong</h3><dl>
${g.problems.map((x) => html`<dt>${inlineMd(x.problem)}</dt><dd>${inlineMd(x.fix)}</dd>`)}
</dl></div>`,
    adminNav('accounts', csrf),
  );
}
