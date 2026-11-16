// Server-rendered HTML. `html` escapes every interpolated value, so page content can't inject markup.
import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

export function layout(title: string, body: Html) {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Switchboard</title>
<style>
  :root { color-scheme: light dark; --fg:#1b1b1f; --bg:#fafafa; --muted:#6b6b76; --line:#e2e2e8; --accent:#2f5bd3; --bad:#b42318; --card:#fff; }
  @media (prefers-color-scheme: dark) { :root { --fg:#ececf1; --bg:#131316; --muted:#9a9aa6; --line:#2c2c33; --accent:#7d9cff; --bad:#ff8a80; --card:#1b1b20; } }
  * { box-sizing: border-box; }
  body { margin:0; font: 15px/1.5 system-ui, -apple-system, sans-serif; color:var(--fg); background:var(--bg); }
  main { max-width: 860px; margin: 0 auto; padding: 24px 16px 64px; }
  h1 { font-size: 22px; margin: 0 0 16px; } h2 { font-size: 17px; margin: 28px 0 8px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; margin:12px 0; }
  table { width:100%; border-collapse: collapse; } td, th { text-align:left; padding:8px 6px; border-bottom:1px solid var(--line); vertical-align: middle; }
  th { font-weight:600; color:var(--muted); font-size:13px; }
  input[type=text], input[type=password] { font:inherit; padding:7px 9px; border:1px solid var(--line); border-radius:7px; background:var(--bg); color:var(--fg); min-width: 0; }
  button { font:inherit; padding:7px 12px; border-radius:7px; border:1px solid var(--line); background:var(--card); color:var(--fg); cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.danger { color:var(--bad); }
  form.inline { display:inline-flex; gap:6px; align-items:center; flex-wrap: wrap; margin: 2px 0; }
  .muted { color:var(--muted); font-size:13px; } .bad { color:var(--bad); } .ok { color: #1a7f37; }
  .row { display:flex; gap:12px; flex-wrap:wrap; align-items:center; }
  code { font-size: 13px; }
  nav { display:flex; gap:16px; margin-bottom: 16px; font-size:14px; } nav a { color: var(--accent); }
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
