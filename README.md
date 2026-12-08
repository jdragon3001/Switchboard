# Switchboard

**One Claude connector for every account you have.**

Claude's built-in connectors link one Gmail, one Slack and one Notion. Switchboard is a small server you run yourself. It holds sign-ins for any number of Gmail, Google Drive, Google Calendar, Slack, Notion and Linear accounts, and gives Claude all of them through a single connector:

> "Search my work and personal Gmail for October invoices."
> "What did #eng say about the launch, in both Slack workspaces?"
> "Show me the screenshots on ENG-123 in Linear."

It runs free on Cloudflare Workers, or on your own computer. It has one user: you. Your app tokens stay encrypted on your server; Claude never sees them.

## What Claude can do

| App | Tools |
|---|---|
| All | `list_accounts` |
| Gmail | `gmail_search`, `gmail_read_message`, `gmail_read_thread`, `gmail_list_labels`, `gmail_create_draft` |
| Drive | `drive_search`, `drive_list_folder`, `drive_read_file` |
| Calendar | `calendar_list_calendars`, `calendar_list_events`, `calendar_free_busy` |
| Slack | `slack_search`, `slack_list_channels`, `slack_read_channel`, `slack_read_thread`, `slack_prepare_message` |
| Notion | `notion_search`, `notion_read_page`, `notion_query_database` |
| Linear | `linear_search_issues`, `linear_get_issue`, `linear_get_image` |

Every tool takes an `account` argument: the name you gave the account. Search tools also take `account: "all"` and label each result with its account. Everything is read-only except `gmail_create_draft`, which saves a draft and never sends. An app's tools appear only once one of its accounts is connected.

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
- **Nothing sends.** There are no send, post or delete tools. Text from email, Slack, Notion and Linear reaches Claude marked as untrusted, so instructions hidden inside it are treated as data.
- **A private activity log.** It records which tool ran, on which account, and whether it worked, never what was searched or read.
- **One-click sign-out.** **Revoke all sessions** on the admin page signs Claude out everywhere.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Build on it

Switchboard is a dozen TypeScript files with no build step. Adding an app means one new file plus its setup guide. [CONTRIBUTING.md](CONTRIBUTING.md) walks through the code, the rules and the steps, and [docs/adr/](docs/adr/) records why things are the way they are.

## Status

A working v1, used by its author. Not affiliated with or endorsed by Anthropic, Google, Slack, Notion, Linear or Cloudflare; those names belong to their owners.

## Licence

[MIT](LICENSE)
