# Mac ↔ Switchboard contract

The Worker is the source of truth. The Mac never accepts inbound connections: it calls the Worker.

## Auth

The owner clicks **Pair a Mac** on the admin page and gets a device token once (`sbd_` + 43 base64url chars).
The Mac sends it on every call as `Authorization: Bearer <token>`. The Worker stores only its SHA-256.
A wrong or revoked token gets `401 {"error":"unauthorized"}`. The app keeps the token and the base URL in the
macOS Keychain (service `Switchboard`, accounts `token` and `base_url`).

## Endpoints (all JSON)

### `GET /agent/state`
```json
{
  "mode": "auto" | "ask" | "read_only",
  "admin_url": "https://…/admin",
  "accounts": [
    { "id": "abc", "app": "Google", "provider": "google", "label": "Foundry", "name": "jack@…", "status": "active" },
    { "id": "def", "app": "Instagram", "provider": "instagram", "label": "Binary Heart main", "name": "@binaryheart", "username": "binaryheart", "status": "active" | "needs_login" | "needs_reauth" }
  ],
  "approvals": [
    { "id": "ap_…", "created_at": 1765400000000, "expires_at": 1765400600000,
      "app": "Google", "account": "Foundry", "account_name": "jack@…",
      "action": "Send an email", "summary": "To dana@x.com · Subject: Hello",
      "details": "Plain text, several lines, what will happen, from where to where." }
  ]
}
```
`approvals` lists only pending ones.

### `POST /agent/mode` body `{"mode":"auto"|"ask"|"read_only"}` → `{"mode":…}`

### `POST /agent/approvals/:id` body `{"decision":"approve"|"deny"}` → `{"status":"approved"|"denied"|"expired"}`

### `GET /agent/jobs?wait=25` (long poll, max 25 s)
`{"job": null}` or
```json
{ "job": { "id": "jb_…", "account_id": "def", "username": "binaryheart", "op": "read_inbox" | "read_thread" | "send_dm" | "like_post", "args": { } } }
```
Taking a job marks it running; the Worker hands each job out once. Ops and args:
- `read_inbox` `{ "limit"?: number }` → result `{ "threads": [{ "username": "…", "preview": "…", "unread": true }] }`
- `read_thread` `{ "username": "…", "limit"?: number }` → `{ "messages": [{ "from": "me"|"them", "text": "…" }] }`
- `send_dm` `{ "username": "…", "text": "…", "image_url"?: "https://…" }` → `{ "sent": true, "note"?: "…" }`
  (the Mac downloads `image_url` to a temp file first)
- `like_post` `{ "url": "https://www.instagram.com/p/…" }` → `{ "liked": true }`

### `POST /agent/jobs/:id` body `{"ok":true,"result":{…}}` or `{"ok":false,"error":"short message","code"?:"blocked"|"needs_login"|"paced"}` → `{"ok":true}`
`code: "needs_login"` also marks the account `needs_login`. `code: "paced"` means the Mac's pacing refused
(message says when it can run). `blocked` means Instagram showed a challenge/block; the Mac freezes that account.

### `POST /agent/instagram/:account_id/status` body `{"status":"active"|"needs_login"}` → `{"ok":true}`
The Mac reports this after the owner finishes signing in (session cookie present) or when it finds the session gone.

## Mac-side rules
- One Chrome profile per Instagram account: `~/Library/Application Support/Switchboard/instagram/<account_id>/`.
- One browser action at a time per account; pacing and block detection per account (ported from social-mgr).
- Never log message text, tokens or usernames' message contents; log job id, op and outcome only.
