<img src="docs/logo.svg" alt="" width="96" height="96">

# Switchboard

**One Claude connector for every account you have.**

Claude's built-in connectors link one Gmail, one Slack and one Notion. Switchboard is a small server you run yourself. It holds sign-ins for any number of Google (Gmail, Drive, Calendar, Docs, Sheets, Slides), Slack, Notion, Linear and Instagram accounts, and gives Claude all of them through a single connector:

> "Search my work and personal Gmail for October invoices."
> "What did #eng say about the launch, in both Slack workspaces?"
> "Show me the screenshots on ENG-123 in Linear."

It runs free on Cloudflare Workers, or on your own computer. It has one user: you. Your app tokens stay encrypted on your server; Claude never sees them.

## What Claude can do

| App | Tools |
|---|---|
| All | `list_accounts`, `switchboard_check`, `view_file` (opens a picture, PDF or document from any app), `upload_link` (hands over a file from your computer) |
| Google, any method | `google_discover`, `google_read`, `google_write` (Gmail, Drive, Calendar, Docs, Sheets, Slides, Forms, Meet, Contacts) |
| Gmail | `gmail_search`, `gmail_read_message`, `gmail_read_thread`, `gmail_list_labels`, `gmail_create_draft`, `gmail_send` (with `folder`, the email and its answers stay out of the inbox; with `from`, it goes from any of the account's send-as addresses, and a reply goes from the address written to), `gmail_create_rule`, `gmail_list_rules`, `gmail_delete_rule` |
| Drive | `drive_search` (including pictures), `drive_list_folder`, `drive_read_file`, `drive_view_image`, `drive_upload_file` |
| Calendar | `calendar_list_calendars`, `calendar_list_events`, `calendar_free_busy` |
| Contacts | `contacts_find` |
| Slack | `slack_search`, `slack_list_channels`, `slack_read_channel`, `slack_read_thread`, `slack_find_people`, `slack_send_message`, `slack_edit_message`, `slack_delete_message`, `slack_upload_file`, and any other method with `slack_read` and `slack_write` |
| Notion | `notion_search`, `notion_read_page`, `notion_query_database`, `notion_create_page`, `notion_update_page`, `notion_edit_content`, `notion_comment`, `notion_add_files`, and the rest of the API with `notion_read` and `notion_write` |
| Linear | `linear_search_issues`, `linear_get_issue`, `linear_create_issue`, `linear_update_issue`, `linear_comment`, and the rest of the API with `linear_read` and `linear_write` |
| Instagram | `instagram_read_inbox`, `instagram_read_thread`, `instagram_send_dm`, `instagram_like_post`, `instagram_comment`, `instagram_post` (photo, video or carousel), `instagram_post_reel`, `instagram_post_story`, `instagram_repost` |
| LinkedIn | `linkedin_find_people`, `linkedin_read_inbox`, `linkedin_read_thread`, `linkedin_send_dm`, `linkedin_connect` (with or without a note), `linkedin_withdraw_invite`, `linkedin_read_invites` (sent or received), `linkedin_accept_invite`, `linkedin_post`, `linkedin_delete_post`, `linkedin_comment`, `linkedin_delete_comment`, `linkedin_like_post`, `linkedin_unlike_post`, `linkedin_repost` |

Every tool takes an `account` argument: the name you gave the account. Search tools also take `account: "all"` and label each result with its account. An app's tools appear only once one of its accounts is connected.

**Files go everywhere.** Messages, emails, pages, issues and Instagram chats list their pictures and files, each with an id. `view_file` opens any of them, and every tool that sends takes a file from any other app: a Slack picture can go out in an email or an Instagram DM. Files up to 20 MB.

Tools that send, post, edit or delete, in every app, follow the **mode** you pick in **Settings** or in the menu-bar app:

- **Auto**: the change runs, and the result names the account it acted as and where it went.
- **Ask in the chat**: Claude shows the change in the chat and asks you before making it, with its own Allow and Deny buttons. Start a new chat after picking it, and leave the tools on **Needs approval** in claude.ai: **Always allow** turns the asking off.
- **Ask in Switchboard** (the default): the change waits, showing the account, the action and every detail, until you approve or deny it on the admin page or from the menu-bar app's notification.
- **Read-only**: those tools disappear and nothing can change.

Instagram and LinkedIn run in a real Chrome window on your Mac, driven by the Switchboard menu-bar app, one saved window per account. See [mac/README.md](mac/README.md). Each of these accounts has **recommended limits** you can change in **Settings**: a daily cap and a random gap per kind of action, active hours, and a pause after the site shows a block. Actions are spaced out automatically. Going over a cap needs your say-so, and Claude must ask you before pushing through. Pictures and videos to post can come from a link or from any connected app.

## Set it up (about 20 minutes)

You need [Node.js](https://nodejs.org) 22.18 or newer and a free [Cloudflare account](https://dash.cloudflare.com/sign-up).

```bash
git clone <this repository's URL> switchboard
cd switchboard
npm install
npm run setup
```

`npm run setup` does the rest, and is safe to run again at any time:

1. Creates `.env` with an encryption key and a random admin password.
2. Deploys Switchboard to Cloudflare. The first time, Wrangler opens your browser to sign in, and Cloudflare creates the database.
3. Finds your Switchboard address, such as `https://switchboard.yourname.workers.dev`, and sends your settings to Cloudflare as encrypted secrets.
4. Creates the database tables and prints your admin page link.

Then:

1. **Open the admin page** and sign in with the `ADMIN_PASSWORD` line from `.env`.
2. **Connect your accounts.** Every app has a **Setup guide** on the admin page, with your own address filled in. The same guides are in [docs/providers.md](docs/providers.md).
   - **Notion** and **Linear** take a key you paste in: a couple of minutes each.
   - **Google** and **Slack** first need a one-time app of your own, about 10 minutes each. Put its ID and secret in `.env`, run `npm run setup` again, then connect as many accounts as you like.
3. **Add Switchboard to Claude.** In claude.ai, open **Customize** → **Connectors** → **Add custom connector**, with the URL `https://<your address>/mcp`. Click **Connect**, then **Allow**. It also appears in Claude Desktop and the mobile apps.

To update later: `git pull && npm run setup`.

## Run it on your own computer

```bash
npm run cli -- keys   # creates .env, once
npm run dev:node      # http://localhost:8787/admin
```

Accounts are stored in `data/switchboard.sqlite`. To reach a local Switchboard from claude.ai, put it behind a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) and set `PUBLIC_URL` in `.env` to the tunnel's address.

To move accounts between your computer and Cloudflare, keep the same `MASTER_KEY` on both, then:

```bash
npm run cli -- export accounts.sql                                         # this computer → file
npx wrangler d1 execute switchboard --remote --file accounts.sql           # file → Cloudflare
npx wrangler d1 export switchboard --remote --no-schema --table accounts --table credentials --output accounts.sql
npm run cli -- import accounts.sql                                         # Cloudflare → this computer
```

## Security

Switchboard holds keys to your email, files and chats, so treat it like a password manager.

- **Encrypted credentials.** Every app credential is encrypted with AES-256-GCM. The key, `MASTER_KEY`, lives only in Cloudflare's secrets or your `.env`, never in the database. Back up `.env`: without `MASTER_KEY`, saved accounts can't be read and must be connected again.
- **Claude's access.** Claude's tokens are stored only as hashes. Access tokens last an hour, and refresh tokens change on every use. Claude can sign in only after you enter the admin password and click **Allow**.
- **You decide what changes.** In **Ask in Switchboard** nothing is sent, edited, posted or deleted until you approve it, and the approval shows which account acts and where the content goes. **Ask in the chat** leaves the asking to Claude, so it is only as strict as Claude's own tool permissions. Read-only mode removes those tools. Text other people wrote reaches Claude marked as untrusted, so instructions hidden inside it are treated as data.
- **Paired Macs.** The menu-bar app signs in with a key from **Pair a Mac**, stored only as a hash and removable with **Unpair**. Instagram and LinkedIn message text passing between the server and the Mac is encrypted at rest.
- **Files.** Files are fetched when asked for and not kept. A download link works for one hour for anyone who has it. A file you upload is encrypted, used for a day at most, then deleted.
- **A private activity log.** It records which tool ran, on which account, and whether it worked, never what was searched or read.
- **One-click sign-out.** **Revoke all sessions** on the admin page signs Claude out everywhere.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Build on it

Switchboard is a dozen TypeScript files with no build step. Adding an app means one new file plus its setup guide. [CONTRIBUTING.md](CONTRIBUTING.md) walks through the code, the rules and the steps, and [docs/adr/](docs/adr/) records why things are the way they are.

## Status

A working v1, used by its author. Not affiliated with or endorsed by Anthropic, Google, Slack, Notion, Linear, Meta or Cloudflare; those names belong to their owners.

## Licence

[MIT](LICENSE)
