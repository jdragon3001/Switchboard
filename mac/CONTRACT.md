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
  "mode": "auto" | "chat" | "ask" | "read_only",
  "admin_url": "https://…/admin",
  "accounts": [
    { "id": "abc", "app": "Google", "provider": "google", "label": "Foundry", "name": "jack@…", "status": "active" },
    { "id": "def", "app": "Instagram", "provider": "instagram", "label": "Binary Heart main", "name": "@binaryheart", "username": "binaryheart", "status": "active" | "needs_login" | "needs_reauth" },
    { "id": "ghi", "app": "LinkedIn", "provider": "linkedin", "label": "Me", "name": "in/jane-doe", "username": "jane-doe", "status": "active" }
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

### `POST /agent/mode` body `{"mode":"auto"|"chat"|"ask"|"read_only"}` → `{"mode":…}`

### `POST /agent/session` → `{"ok":true}` with the admin session cookie (`sb_session`, 12 hours)
The app puts the cookie in its own window, so the owner sees the whole admin site there without a password. Links to other
hosts (Google or Slack sign-in, guides) open in the default browser. `switchboard://signin/<account id>` starts the
Instagram or LinkedIn sign-in for that account, from the app's window or from any browser on this Mac.

### `POST /agent/approvals/:id` body `{"decision":"approve"|"deny"}` → `{"status":"approved"|"denied"|"expired"}`

### `GET /agent/jobs?wait=25&tz=America/New_York` (long poll, max 25 s)
`tz` is the Mac's IANA time zone; the Worker uses it for active hours.
The Mac polls without a break, also while a job runs: a Mac unseen for 40 s counts as off, and the Worker then
refuses new Instagram and LinkedIn actions (`mac_offline`) unless the owner chose to queue them.
The Mac stops a job after 20 minutes; the Worker calls one lost after 40 and never hands it out again. Outside media
links must be https, and the Mac refuses any that lead into a private network, also after a redirect.
`{"job": null}` or
```json
{ "job": { "id": "jb_…", "account_id": "def", "username": "binaryheart", "op": "read_inbox" | "read_thread" | "send_dm" | "like_post" | "comment" | "post" | "reel" | "story" | "repost" | "unlike_post" | "undo_repost" | "delete_comment" | "delete_post" | "edit_caption" | "delete_story" | "unsend_dm" | "accept_request" | "delete_request" | "li_…", "args": { } } }
```
Taking a job marks it running; the Worker hands each job out once, and only once it is due: the Worker spaces
actions out itself (see Limits), so the Mac runs every job it gets straight away. Ops and args:
- `read_inbox` `{ "folder"?: "inbox" | "requests" | "hidden_requests", "limit"?: number }` → result
  `{ "threads": [{ "name": "display name", "username"?: "…", "preview": "…", "unread": true }] }` (never opens a thread,
  which would mark it read; no username for a group chat, or when two people share a display name and preview)
- `read_thread` `{ "username": "…", "limit"?: number }` → `{ "messages": [{ "from": "me"|"them", "text": "…", "media"?: [{ "kind": "image"|"video"|"post"|"other", "file"?: "upload:…", "link"?: "…" }] }] }`
  (opens the chat, so the person sees "Seen" unless it is a request not accepted yet). The Mac sends the newest 10
  pictures and videos to `/agent/files` and puts the ids it gets back in `file`; `link` is a shared post; `other` is
  something that is neither, such as a voice message.
- `send_dm` `{ "username": "…", "text"?: "…", "media"?: [Media] (one) }` (text, media or both) → `{ "sent": true, "note"?: "…" }`
- `like_post` `{ "url": "https://www.instagram.com/p/…" }` → `{ "liked": true }`
- `comment` `{ "url": "https://www.instagram.com/p/… or /reel/…", "text": "…" }` → `{ "commented": true }`
- `post` `{ "media": [Media, … up to 10], "caption"?: "…" }` → `{ "posted": true, "url"?: "https://www.instagram.com/p/…" }`
  One item is a single photo/video post; several make a carousel.
- `reel` `{ "media": [Media] (one video), "caption"?: "…" }` → `{ "posted": true, "url"?: "…" }`
- `story` `{ "media": [Media] (one image or video) }` → `{ "posted": true }`
- `repost` `{ "url": "https://www.instagram.com/p/… or /reel/…" }` → `{ "reposted": true }`
  If Instagram's website offers no repost for that post, fail with `code: "not_supported"`.

Undo and edit ops. Each acts only on the account's own content, matches exactly, and fails without changing
anything when the target is missing or ambiguous:
- `unlike_post` `{ "url" }` → `{ "unliked": true, "note"?: "was not liked" }`
- `undo_repost` `{ "url" }` → `{ "undone": true, "note"?: "was not reposted" }`
- `delete_comment` `{ "url", "text" }` → `{ "deleted": true }` (the account's own comment with exactly this text; newest if several)
- `delete_post` `{ "url" }` → `{ "deleted": true }` (post or Reel)
- `edit_caption` `{ "url", "caption" }` → `{ "edited": true }` (replaces the whole caption)
- `delete_story` `{ "which": "latest" | "all" }` → `{ "deleted": number }`
- `unsend_dm` `{ "username", "text" }` → `{ "unsent": true }` (the account's own message with exactly this text; newest if several)
- `accept_request` `{ "username" }` → `{ "accepted": true, "note"?: "…" }` (a note when the chat was already open)
- `delete_request` `{ "username" }` → `{ "deleted": true }` (only a waiting request, never an accepted chat)

LinkedIn ops start with `li_`, so a Mac app older than them answers "unknown op" instead of running them on Instagram.
`username` is the end of a profile link, or the id LinkedIn gives a person (`ACo…`, whose case matters); `url` is always
`https://www.linkedin.com/feed/update/urn:li:<activity|share|ugcPost>:<number>/`:
- `li_find_people` `{ "query", "limit"? }` → `{ "people": [{ "name", "username", "degree": "1st"|"2nd"|"3rd+"|"You", "headline", "place" }] }`
- `li_read_inbox` `{ "limit"? }` → `{ "threads": [{ "name", "username"?, "preview", "when", "unread" }] }` (opens no chat; no
  username for a group chat or when two people share the name)
- `li_read_thread` `{ "username", "limit"? }` → `{ "messages": … }` as in `read_thread` (marks the chat read)
- `li_send_dm` `{ "username", "text"?, "media"?: [Media] (one) }` → `{ "sent": true }`. `not_supported` when not connected: it never sends InMail.
- `li_connect` `{ "username", "note"? }` → `{ "invited": true, "with_note": boolean, "note"?: "…" }`, reported only once the invitation
  shows in the list of sent ones. `not_supported`, with nothing sent, when no notes are left or no invitation is offered.
- `li_withdraw_invite`, `li_accept_invite` `{ "username" }` → `{ "withdrawn": true }`, `{ "accepted": true }`
- `li_read_invites` `{ "direction"?: "received" | "sent", "limit"? }` → `{ "invites": [{ "name", "username", "about" }] }`; `about` holds
  each row's text, such as its headline, "Sent today" and the note
- `li_post` `{ "text"?, "media"?: [Media] (up to 9 pictures, or one video) }` → `{ "posted": true, "url"? }`
- `li_comment` `{ "url", "text" }` → `{ "commented": true }`; `li_delete_comment` `{ "url", "text" }` → `{ "deleted": true }` (own, exact text, newest)
- `li_like_post`, `li_unlike_post` `{ "url" }` → `{ "liked": true }`, `{ "unliked": true }`, with a `note` when nothing needed doing
- `li_repost` `{ "url", "text"? }` → `{ "reposted": true, "url"? }`; `li_delete_post` `{ "url" }` → `{ "deleted": true }`

`Media` is `{ "url": "https://…", "kind": "image" | "video" }`. When the URL starts with the Worker's base URL
(`…/agent/media/<id>`), the Mac must send its device bearer token to download it (the Worker streams the file from
the connected app that holds it). Other https URLs are downloaded without credentials. The Mac downloads every Media item
to a temp file before acting and deletes it after. Max 100 MB per item.

### `POST /agent/jobs/:id` body `{"ok":true,"result":{…}}` or `{"ok":false,"error":"short message","code"?:"blocked"|"needs_login"|"not_supported"}` → `{"ok":true}`
`code: "needs_login"` also marks the account `needs_login`. `blocked` means the site showed a challenge, block or
"we limit how often" notice; the Worker records it and warns before the next action on that account.

### `GET /agent/media/:id`
Streams a file the Worker prepared for a job (bearer token required). 404 once the job is finished.

## Limits

The Worker owns the recommended limits (per account, editable on the admin Settings page): a daily cap, a
randomised gap between actions of the same kind, active hours, and a pause after the site blocks. It delays a job
(holds it back from `/agent/jobs`) to respect the gap and active hours, and refuses an action over the daily cap or
during a pause unless the owner chose to push through. The Mac no longer refuses jobs for pacing; it keeps block
detection and reports `blocked`.

### `POST /agent/files?name=<file name>` with the file's bytes as the body and its type as `Content-Type` → `{"file":"upload:…"}`
Keeps a picture or video from a chat for a day, encrypted, up to 20 MB.

### `POST /agent/accounts/:account_id/status` body `{"status":"active"|"needs_login"}` → `{"ok":true}`
The Mac reports this after the owner finishes signing in (session cookie present) or when it finds the session gone. `/agent/instagram/…`
is the same endpoint under the name Mac apps before LinkedIn call.

## Mac-side rules
- One Chrome profile per account: `~/Library/Application Support/Switchboard/<instagram|linkedin>/<account_id>/`.
- One browser action at a time per account; block detection per account (ported from social-mgr). Human-like
  pauses and typing stay; daily caps and gaps live on the Worker.
- Never log message text, tokens or usernames' message contents; log job id, op and outcome only.
