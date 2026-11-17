// Server-rendered HTML. `html` escapes every interpolated value, so page content can't inject markup.
import { html, raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import type { Guide, Section } from './guides.ts';

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

export function layout(title: string, body: Html) {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Switchboard</title>
<style>
  :root { color-scheme: light dark;
    --fg:#17171c; --bg:#f6f6f8; --card:#fff; --muted:#6b6b78; --line:#e6e6ec; --soft:#f1f1f5;
    --accent:#3355d6; --accent-fg:#fff; --ok:#16794a; --ok-bg:#e7f6ee; --bad:#b42318; --bad-bg:#fdecea; }
  @media (prefers-color-scheme: dark) { :root {
    --fg:#ececf1; --bg:#111114; --card:#1a1a1f; --muted:#9a9aa8; --line:#2b2b33; --soft:#232329;
    --accent:#7d9cff; --accent-fg:#0b0b10; --ok:#5fd394; --ok-bg:#15291f; --bad:#ff8a80; --bad-bg:#2f1716; } }
  * { box-sizing: border-box; }
  body { margin:0; font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color:var(--fg); background:var(--bg); -webkit-font-smoothing: antialiased; }
  main { max-width: 820px; margin: 0 auto; padding: 0 16px 72px; }
  a { color: var(--accent); }
  h1 { font-size: 24px; letter-spacing: -0.01em; margin: 28px 0 16px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 32px 0 10px; }
  header.top { display:flex; align-items:center; gap:20px; padding:18px 0; border-bottom:1px solid var(--line); }
  header.top .brand { font-weight:700; font-size:17px; letter-spacing:-0.01em; margin-right:auto; display:flex; align-items:center; gap:8px; }
  header.top .brand i { width:22px; height:22px; border-radius:6px; background:var(--accent); display:inline-block; }
  header.top nav { display:flex; gap:4px; }
  header.top nav a { color:var(--muted); text-decoration:none; padding:6px 10px; border-radius:7px; font-size:14px; }
  header.top nav a[aria-current] { color:var(--fg); background:var(--soft); }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px; margin:12px 0; }
  .flash { border-radius:10px; padding:12px 16px; margin:20px 0 0; background:var(--ok-bg); color:var(--ok); }
  .flash.bad { background:var(--bad-bg); color:var(--bad); }
  .connector { display:flex; align-items:center; gap:12px; flex-wrap:wrap; }
  .connector code { flex:1; min-width:0; overflow-wrap:anywhere; background:var(--soft); padding:8px 12px; border-radius:8px; font-size:13px; }
  .app { padding:0; }
  .app-head { display:flex; align-items:center; gap:12px; padding:14px 18px; border-bottom:1px solid var(--line); }
  .app-head h3 { margin:0; font-size:16px; }
  .logo { width:30px; height:30px; border-radius:8px; color:#fff; font-weight:700; display:grid; place-items:center; font-size:15px; flex:none; }
  .count { margin-left:auto; color:var(--muted); font-size:13px; }
  .guide-link { font-size:13px; padding:4px 10px; border:1px solid var(--line); border-radius:7px; text-decoration:none; }
  .acct { display:flex; align-items:center; gap:12px; padding:12px 18px; border-bottom:1px solid var(--line); flex-wrap:wrap; }
  .acct .who { flex:1; min-width:180px; }
  .acct .label { font-weight:600; }
  .acct .sub { color:var(--muted); font-size:13px; overflow-wrap:anywhere; }
  .pill { font-size:12px; padding:2px 9px; border-radius:99px; background:var(--ok-bg); color:var(--ok); white-space:nowrap; }
  .pill.bad { background:var(--bad-bg); color:var(--bad); }
  .actions { display:flex; gap:6px; align-items:center; }
  .empty { padding:14px 18px; color:var(--muted); font-size:14px; border-bottom:1px solid var(--line); }
  .add { padding:14px 18px; background:var(--soft); border-radius:0 0 11px 11px; }
  .add form, form.row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin:0; }
  .add input { flex:1; min-width:140px; }
  .hint { color:var(--muted); font-size:13px; margin:8px 0 0; }
  details.more { position:relative; }
  details.more > summary { list-style:none; }
  details.more > summary::-webkit-details-marker { display:none; }
  details.more[open] > .menu { position:absolute; right:0; top:calc(100% + 6px); z-index:5; background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px; width:min(300px, 85vw); box-shadow:0 8px 24px rgba(0,0,0,.12); display:grid; gap:10px; }
  .menu form { display:flex; gap:6px; margin:0; } .menu input { flex:1; min-width:0; }
  table { width:100%; border-collapse: collapse; } td, th { text-align:left; padding:9px 8px; border-bottom:1px solid var(--line); vertical-align: middle; font-size:14px; }
  th { font-weight:600; color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  .table-wrap { overflow-x:auto; }
  input[type=text], input[type=password] { font:inherit; font-size:14px; padding:8px 11px; border:1px solid var(--line); border-radius:8px; background:var(--card); color:var(--fg); min-width:0; }
  input:focus-visible, button:focus-visible, summary:focus-visible, a:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  button, summary.btn { font:inherit; font-size:14px; padding:7px 13px; border-radius:8px; border:1px solid var(--line); background:var(--card); color:var(--fg); cursor:pointer; white-space:nowrap; }
  button:hover, summary.btn:hover { background:var(--soft); }
  button.primary { background:var(--accent); border-color:var(--accent); color:var(--accent-fg); font-weight:600; }
  button.primary:hover { filter:brightness(1.08); background:var(--accent); }
  button.danger { color:var(--bad); }
  button.small, summary.btn.small { padding:5px 10px; font-size:13px; }
  .muted { color:var(--muted); font-size:13px; } .bad { color:var(--bad); } .ok { color: var(--ok); }
  .split { display:flex; gap:12px; flex-wrap:wrap; align-items:center; justify-content:space-between; }
  code { font-size: 13px; background:var(--soft); padding:1px 5px; border-radius:5px; overflow-wrap:anywhere; }
  pre { background:var(--soft); border-radius:8px; padding:12px 14px; overflow-x:auto; font-size:13px; line-height:1.45; margin:10px 0 0; }
  pre code { background:none; padding:0; }
  .guide ol { padding-left:22px; margin:0; } .guide li { margin:0 0 12px; padding-left:4px; } .guide li:last-child { margin-bottom:0; }
  .guide h3 { font-size:16px; margin:0 0 12px; } .guide p.lead { font-size:16px; color:var(--muted); margin:0 0 8px; }
  .guide dl { margin:0; } .guide dt { font-weight:600; margin-top:12px; } .guide dt:first-child { margin-top:0; } .guide dd { margin:2px 0 0; color:var(--muted); }
  .guide ul { margin:0; padding-left:20px; } .guide ul li { margin-bottom:6px; }
  .back { display:inline-block; margin-top:24px; font-size:14px; text-decoration:none; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function loginPage(returnTo: string, error?: string) {
  return layout(
    'Sign in',
    html`<h1>Switchboard</h1>
<div class="card">
  <form method="post" action="/admin/login" class="row">
    <input type="hidden" name="return_to" value="${returnTo}">
    <input type="password" name="password" placeholder="Admin password" autocomplete="current-password" required autofocus style="flex:1">
    <button class="primary" type="submit">Sign in</button>
  </form>
  ${error ? html`<p class="bad">${error}</p>` : ''}
</div>`,
  );
}

export function messagePage(title: string, message: string, status: 'ok' | 'bad' = 'bad') {
  return layout(
    title,
    html`<h1>${title}</h1><div class="card"><p class="${status}">${message}</p><p><a href="/admin">Back to Switchboard</a></p></div>`,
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
<div class="card">
  <p>It will be able to call every Switchboard tool on every connected account.</p>
  <p>After you allow it, you'll be sent to <strong>${p.redirectHost}</strong>.</p>
  ${
    p.loopback
      ? html`<p class="bad">This app runs on your own computer (a localhost address). Only allow it if you just started this sign-in yourself, for example from Claude Code or the MCP Inspector.</p>`
      : ''
  }
  <form method="post" action="/authorize" class="row">
    <input type="hidden" name="csrf" value="${p.csrf}">
    ${Object.entries(p.params).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}
    <button class="primary" type="submit" name="decision" value="allow">Allow</button>
    <button type="submit" name="decision" value="deny">Deny</button>
  </form>
</div>`,
  );
}

export function infoPage(title: string, body: Html) {
  return layout(title, html`<h1>${title}</h1><div class="card">${body}</div>`);
}

export function adminHeader(current: 'accounts' | 'activity', csrf: string) {
  const link = (href: string, name: string, key: typeof current) =>
    current === key
      ? html`<a href="${href}" aria-current="page">${name}</a>`
      : html`<a href="${href}">${name}</a>`;
  return html`<header class="top">
  <span class="brand"><i></i>Switchboard</span>
  <nav>${link('/admin', 'Accounts', 'accounts')}${link('/admin/activity', 'Activity', 'activity')}</nav>
  <form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="${csrf}"><button class="small" type="submit">Sign out</button></form>
</header>`;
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

export function guidePage(appName: string, g: Guide, csrf: string) {
  const section = (sec: Section) => html`<div class="card guide"><h3>${sec.title}</h3><ol>
${sec.steps.map((st) => html`<li>${inlineMd(st.text)}${st.code ? html`<pre><code>${st.code}</code></pre>` : ''}</li>`)}
</ol></div>`;
  return layout(
    `${appName} setup`,
    html`${adminHeader('accounts', csrf)}
<a class="back" href="/admin">← Accounts</a>
<h1>Connect ${appName}</h1>
<div class="guide"><p class="lead">${inlineMd(g.intro)}</p></div>
${g.once ? section(g.once) : ''}
${section(g.each)}
${g.notes?.length ? html`<div class="card guide"><h3>Good to know</h3><ul>${g.notes.map((n) => html`<li>${inlineMd(n)}</li>`)}</ul></div>` : ''}
<div class="card guide"><h3>If something goes wrong</h3><dl>
${g.problems.map((x) => html`<dt>${inlineMd(x.problem)}</dt><dd>${inlineMd(x.fix)}</dd>`)}
</dl></div>`,
  );
}
