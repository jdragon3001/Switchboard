# 0003: Writes behind a mode, full Google access, Instagram through the Mac

Date: 2026-12-11 · Status: accepted

## Context

v1 was read-only: no tool could send, post or delete, so the owner kept separate gws MCP servers for anything that changed Google data. The owner wants one connector that can do everything, across every Google account and several Instagram accounts per brand, while always knowing which account acts and where content comes from and goes.

## Decision

- **A mode decides every write.** Tools that change something are `kind: 'write'` and must give a `preview` (account, action, details). `callTool` applies one global mode, stored in the database and shared by the admin page and the Mac app: `auto` runs the change; `ask` (the default) stores the call encrypted and waits up to 45 seconds for the owner's decision, then hands back an id for `switchboard_check`; `read_only` hides and refuses write tools. An approved call runs exactly once, claimed by whichever side reaches it first.
- **Full Google access through Discovery.** Rather than one hand-written tool per method, `google_discover`, `google_read` (GET only) and `google_write` (everything else, with optional file upload) reach any Gmail, Drive, Calendar, Docs, Sheets or Slides method from Google's published Discovery documents, the same approach gws takes. Scopes become the full ones; existing accounts reconnect once. Curated tools stay where they read better (`gmail_send`, `drive_view_image`, the searches).
- **Instagram through a browser on the Mac.** Instagram offers no API for a personal account's DMs, so the owner chose browser sign-in, as in the earlier social-mgr tool, accepting the ban risk. The Worker stays the one connector and the source of truth; the Mac pulls jobs over `/agent/*` with a paired device key (stored hashed), so it needs no tunnel or inbound port. Job arguments and results are encrypted at rest.
- **A Swift menu-bar app** shows the mode, approvals (with notifications), Instagram sign-ins, and runs the Node browser agent.

## Rejected

- *Run everything on the Mac behind a tunnel:* Google would stop whenever the Mac sleeps.
- *Meta's official Instagram API:* needs Business accounts and App Review, and cannot send the first message.
- *Importing the gws sign-ins:* their refresh tokens had expired (`invalid_grant`), so accounts sign in again through Switchboard.

## Consequences

The "no tool sends, posts or deletes" rule is replaced by "every change goes through the mode". The `settings` table that 0002 deferred now exists. Cloudflare's free plan counts the Mac's long polls as requests (about 3,500 a day), well under its limit.
