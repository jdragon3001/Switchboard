# Switchboard

One Claude connector for every account you have. Switchboard is a small, self-hosted MCP server that holds sign-ins for any number of Gmail, Google Drive, Google Calendar, Slack, Notion and Linear accounts, and lets Claude use all of them in one conversation: "search my work and personal Gmail for October invoices", "what did #eng say about the launch in both Slack workspaces?"

It runs free on Cloudflare Workers, or on your own computer. It has one user: you.

## How it works

1. You open Switchboard's admin page, click **Connect Google**, sign in, and label the account `work`. Repeat for each account.
2. Switchboard encrypts each sign-in and refreshes expired tokens itself.
3. You add Switchboard to Claude once, as a custom connector. Claude signs in through Switchboard's own page, protected by your admin password.
4. Claude calls tools such as `gmail_search(account="work", query="invoice")`. Search tools also take `account="all"` and tag each result with its account.

Claude never sees your app tokens: they stay encrypted inside Switchboard.

## Tools (v1)

| App | Tools |
|---|---|
| All | `list_accounts` |
| Gmail | `gmail_search`, `gmail_read_message`, `gmail_read_thread`, `gmail_list_labels`, `gmail_create_draft` |
| Drive | `drive_search`, `drive_list_folder`, `drive_read_file` |
| Calendar | `calendar_list_calendars`, `calendar_list_events`, `calendar_free_busy` |
| Slack | `slack_search`, `slack_list_channels`, `slack_read_channel`, `slack_read_thread`, `slack_prepare_message` |
| Notion | `notion_search`, `notion_read_page`, `notion_query_database` |
| Linear | `linear_search_issues`, `linear_get_issue`, `linear_get_image` (shows an image attached to an issue, up to 2 MB) |

Everything is read-only except `gmail_create_draft`, which saves a draft and never sends. An app's tools appear only once one of its accounts is connected.

## Quick start (Cloudflare Workers)

You need Node.js 22.18 or newer and a free Cloudflare account.

```bash
npm install
cp .env.example .env
npm run cli -- setup                  # adds MASTER_KEY and a random admin password to .env
npx wrangler login
npx wrangler d1 create switchboard    # paste the database_id into wrangler.toml
```

1. Set `PUBLIC_URL` in `.env` to `https://switchboard.<your-subdomain>.workers.dev`.
2. Create the Google and Slack apps as described in [docs/providers.md](docs/providers.md), and put their IDs and secrets in `.env`.
3. Send the settings to Cloudflare: `npx wrangler secret put <NAME>` for `PUBLIC_URL`, `MASTER_KEY`, `ADMIN_PASSWORD_HASH`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET`.
4. `npm run deploy`.
5. Open `https://<host>/admin`, sign in with `ADMIN_PASSWORD` from `.env`, and connect your accounts.
6. In claude.ai, open **Customize** → **Connectors** → **Add custom connector**, with the URL `https://<host>/mcp`.

## Running on your own computer

`npm run dev:node` serves Switchboard on `http://localhost:8787`, with a SQLite file in `data/`. To move accounts between the two, keep the same `MASTER_KEY` on both sides:

```bash
npm run cli -- export accounts.sql                                         # this computer → file
npx wrangler d1 execute switchboard --remote --file accounts.sql           # file → Cloudflare
npx wrangler d1 export switchboard --remote --no-schema --table accounts --table credentials --output accounts.sql
npm run cli -- import accounts.sql                                         # Cloudflare → this computer
```

The export holds only encrypted credentials. To reach a local server from claude.ai, put it behind a named Cloudflare Tunnel and set `PUBLIC_URL` to the tunnel's address.

## Security

Switchboard holds keys to your email, files and chats, so treat it like a password manager.

- Every app credential is encrypted with AES-256-GCM. The key, `MASTER_KEY`, lives only in Worker secrets or `.env`, never in the database. Each ciphertext is bound to its account, so rows can't be swapped.
- Claude's access and refresh tokens are stored only as SHA-256 hashes. Access tokens last an hour. Refresh tokens rotate on every use, and reusing an old one revokes the whole sign-in.
- Claude can sign in only after you enter the admin password and click **Allow**. Redirect addresses are allowlisted, and codes are single-use and bound to PKCE.
- There are no send or post tools. Content from email, Slack, Notion and Linear is wrapped in `<untrusted_content>` so Claude treats instructions inside it as data.
- The activity log records the tool, account, result and duration of each call, never what was searched or read.

See [SECURITY.md](SECURITY.md) to report a vulnerability. Each person who runs Switchboard owns and is responsible for their own deployment.

## Development

```bash
npm run typecheck && npm run lint && npm test
node scripts/smoke.ts https://<host>    # live sign-in plus tool calls
```

[CLAUDE.md](CLAUDE.md) holds the code rules. [docs/adr/](docs/adr/) records the decisions, including where the build differs from the original plan.

## Licence

MIT
