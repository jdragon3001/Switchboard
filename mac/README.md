# Switchboard for Mac

A menu-bar app plus a small Node helper. Instagram has no public API, so the helper drives a real Google Chrome on this Mac, one saved profile per account. The Mac never accepts inbound connections: it only calls your Worker. The HTTP contract is in `CONTRACT.md`.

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

The first launch of an ad-hoc signed app may need right-click, Open. Rebuilding changes the signature, so macOS may ask again for Keychain access: choose Always Allow.

## Run

The menu-bar icon shows connection status, the mode (Auto / Ask every time / Read-only), pending approvals with Approve and Deny (also as notifications), your Instagram accounts, Open admin page, Start at login, and Quit. "Start at login" works best with the app in `~/Applications` or `/Applications`.

To sign an Instagram account in, click **Sign in** next to it. A Chrome window opens on that account's profile at the Instagram login page; sign in normally and the window closes itself and reports back. If the helper still has Chrome open for that account it waits for it to close (about a minute and a half after its last action).

Instagram pacing (per account): 10 DMs and 30 likes a day, at least 4 minutes between DMs and 45 seconds between likes, 9:00 to 21:00 local time only. A block page freezes that account for 48 hours. Nothing is retried after a failed send. Profiles and pacing state live in `~/Library/Application Support/Switchboard/instagram/`. The helper's log (job id, op, outcome only) is `~/Library/Logs/Switchboard/agent.log`.

## Develop and test

```bash
cd mac/agent && npm install && node --test     # pacing and the job loop against a fake server
node dev/fake-server.ts                         # fake Worker on :8799, prints a token
SWITCHBOARD_URL=http://127.0.0.1:8799 SWITCHBOARD_TOKEN=<token> node src/main.ts      # run the helper by hand
SWITCHBOARD_URL=… SWITCHBOARD_TOKEN=… node src/main.ts login <account_id>            # sign in by hand
```

Setting `SWITCHBOARD_URL` and `SWITCHBOARD_TOKEN` when launching the app binary skips the Keychain, for trying it against the fake server.
