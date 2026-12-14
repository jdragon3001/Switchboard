# Switchboard for Mac

A menu-bar app plus a small Node helper. Instagram and LinkedIn have no API for a person's own messages, so the helper drives a real Google Chrome on this Mac, one saved profile per account. The Mac never accepts inbound connections: it only calls your Worker. The HTTP contract is in `CONTRACT.md`.

- `agent/` the Node helper (`playwright-core`, drives the installed Chrome). Runs `.ts` files directly on Node 22.18+.
- `app/` the SwiftUI menu-bar app. It starts and supervises the helper.

## Build

Needs Node 22.18+, Google Chrome, and the Swift toolchain (Xcode or Command Line Tools).

```bash
mac/app/build.sh              # makes mac/build/Switchboard.app (ad-hoc signed)
mac/app/build.sh --install    # also copies it to ~/Applications
```

The helper and its one dependency are copied inside the app, so the app is self-contained apart from Node and Chrome.

## Pair

1. On the admin page click **Pair a Mac**. Copy the web address and the device token (`sbd_…`, shown once).
2. Open `Switchboard.app`. On first run a window asks for both; they go to the Keychain (service `Switchboard`, accounts `base_url` and `token`).

The first launch of an ad-hoc signed app may need right-click, Open. Rebuilding changes the signature, so macOS may ask again for Keychain access: choose Always Allow. Build with `SIGN_ID="Apple Development: …"` (from `security find-identity -v -p codesigning`) to be asked only once.

## Run

The app has a Dock icon, which opens its window, and a menu-bar icon with the same content. Closing the window leaves it running. It shows connection status, the mode (Ask in the chat / Ask in Switchboard / Auto / Read-only), pending approvals with Approve and Deny (at the top of every page, in the menu, as notifications, and as a number on the Dock icon), your Instagram and LinkedIn accounts, Open admin page, Start at login, and Quit. "Start at login" works best with the app in `~/Applications` or `/Applications`.

To sign an account in, click **Sign in** next to it. A Chrome window opens on that account's profile at the Instagram or LinkedIn login page; sign in normally and the window closes itself and reports back. If the helper still has Chrome open for that account it waits for it to close (about a minute and a half after its last action).

What the helper can do on Instagram: read the inbox and a thread (with its pictures), send a DM (text, a picture, or both), like, comment, post (one photo or video, or a carousel of up to 10), reel, story, and repost, plus the undo and edit ops: unlike, undo repost, delete a comment, delete a post, edit a caption, delete stories, and unsend a DM. Those act only on the account's own content, match text exactly, answer any confirm dialog, then reload and verify the target is gone before reporting success; if unsure they fail and never retry. Reposting counts the Repost icons first (one means not reposted, two means reposted) and never clicks twice, because a second click undoes it. The Worker owns the limits (daily caps, gaps, active hours, pauses after a block); the Mac runs every job it is given straight away, one action at a time per account. It keeps human-like pauses and typing and watches for challenge or "we limit how often" pages, which it reports as `blocked`. A failed post, comment or message is never retried. Media is downloaded to a temp file first (the device token is sent only to the Worker's own `/agent/media/` URLs; 100 MB per item) and deleted afterwards.

Account check: after every Chrome launch (desktop, and again for the phone-sized story launch) the helper confirms the signed-in username, read from the avatar in the navigation, is the account's username from the job, before doing anything. A different user fails the job as `needs_login` with "signed in as @x, expected @y"; no avatar found fails the job too. The result is cached for that browser context. The Sign in button does the same check at the end and reports a mismatch instead of "signed in" and signs that person out of the Chrome profile, so the next try starts at the login page.

`read_inbox` lists the inbox, the message requests or the hidden requests, and never opens a row, so nothing is marked read. Rows show display names; the usernames come from the data the page itself loads to draw the list. Reading a request with `read_thread` does not tell the sender; replying needs `accept_request` first, after which the sender can see when messages are read. `delete_request` removes a waiting request and refuses an accepted chat. A conversation is found by Instagram's search for the exact username, then checked against the name in its header.

Stories: the desktop site cannot upload a story, only the mobile site can. A browser context cannot turn into a phone after it starts, so for a story job the helper closes that account's Chrome, reopens the same profile with an Android Chrome phone setup (user agent, 412 px screen, touch), uses the mobile + → Story button, then closes it. The next job reopens the normal desktop Chrome. If Instagram shows no Repost icon the repost job fails with `not_supported`.

Profiles live in `~/Library/Application Support/Switchboard/instagram/` and `…/linkedin/`. The helper's log (job id, op, outcome only) is `~/Library/Logs/Switchboard/agent.log`.

The Instagram page steps were checked live on a test account on 2026-12-11, except video in a carousel and a picture DM to someone who has accepted the chat (Instagram refuses pictures before that, and the result says so). Instagram changes its pages; the steps are in `agent/src/ig-steps.ts`, `agent/src/ig-undo.ts` and `agent/src/browser.ts`, one small named step each, and every failure message says which step failed.

What it can do on LinkedIn: find people, read the inbox and a chat, send a message (text, a picture or video, or both), invite someone to connect with or without a note, withdraw, list and accept invitations, post (text, up to 9 pictures, or one video), comment, like and repost, and undo: delete a comment or a post, unlike. The steps are in `agent/src/li-steps.ts`.

- Who is signed in is read from where `linkedin.com/in/me/` leads, after every Chrome launch.
- `li_read_inbox` uses the new-message page, because `/messaging/` opens the newest chat and marks it read.
- A chat is opened from the Message button on the person's own profile, or by their LinkedIn id, then checked against the link in the chat's header. A chat that would be paid InMail is refused. Opening a profile shows up in that person's "who viewed your profile".
- An invitation counts as sent only once it is in LinkedIn's list of sent invitations.
- Buttons are found by their English names, so that LinkedIn account must be set to English.

The page structure was read live on 2026-12-13, but only looked at: no LinkedIn write has been done on the real site yet. `agent/test/linkedin.test.ts` proves the steps against a mock.

Not possible yet on Instagram: unsending a picture, editing a comment (the website only deletes), and reading message requests. A `/reel/` link is always opened in its `/p/` form, because the website turns `/reel/` into a feed of other people's reels.

## Develop and test

```bash
cd mac/agent && npm install && node --test     # the job loop against a fake server, and the browser steps against a mock instagram.com in headless Chrome
node dev/fake-server.ts                         # fake Worker on :8799, prints a token
SWITCHBOARD_URL=http://127.0.0.1:8799 SWITCHBOARD_TOKEN=<token> node src/main.ts      # run the helper by hand
SWITCHBOARD_URL=… SWITCHBOARD_TOKEN=… node src/main.ts login <account_id> [username]            # sign in by hand
```

Setting `SWITCHBOARD_URL` and `SWITCHBOARD_TOKEN` when launching the app binary skips the Keychain, for trying it against the fake server.
