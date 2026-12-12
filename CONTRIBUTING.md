# Contributing to Switchboard

Thanks for helping. Switchboard is small on purpose: about a dozen source files, three runtime dependencies, and no build step. This page is everything you need to change it.

## Get it running (5 minutes, no Cloudflare needed)

You need Node.js 22.18 or newer.

```bash
npm install
npm test                 # runs offline in about a second
npm run cli -- keys      # creates .env with MASTER_KEY and an admin password
npm run dev:node         # http://localhost:8787/admin, password is ADMIN_PASSWORD in .env
```

The local server stores accounts in `data/switchboard.sqlite`. Notion and Linear connect locally with just a key. Google connects locally too once you add `http://localhost:8787/callback/google` to your Google client. Slack only connects over `https`, so test Slack on a deployed copy.

Before you open a pull request, run the same checks CI runs:

```bash
npm run typecheck && npm run lint && npm test
```

## How the code is laid out

| Path | What it does |
|---|---|
| `src/app.ts` | Builds the one Hono app: security headers, CORS, and the routes below. |
| `src/oauth.ts` | The OAuth server Claude signs in through: discovery, client registration, `/authorize`, `/token`. |
| `src/mcp.ts` | The MCP endpoint: `tools/list` and `tools/call`, the `account` argument, `"all"`, and the activity log. |
| `src/admin.ts` | The admin pages and the flows that connect accounts. |
| `src/pages.ts` | Every page's HTML and CSS. |
| `src/guides.ts` | The setup guide for each app. `npm run docs` turns it into `docs/providers.md`. |
| `src/providers/` | One file (or folder) per app. `kit.ts` holds the shared parts: `tool()`, `CallCtx`, token refresh and API error handling. |
| `src/db.ts` | All the SQL. `migrations/` holds the schema. |
| `src/crypto.ts` | AES-GCM encryption, hashing and random tokens. |
| `src/runtime/worker.ts`, `src/runtime/node.ts` | The only files that differ between Cloudflare and Node. |
| `src/cli.ts` | `npm run setup` and the other commands. |
| `test/` | `node:test` tests. Provider tests use a scripted `fetch`, never a real API. |
| `scripts/smoke.ts` | Signs in like Claude does and calls tools on a live server. |

## Rules

These keep Switchboard safe to trust with someone's email. A change that breaks one needs a good reason, written down in `docs/adr/`.

- **TypeScript that Node can run as is.** Node runs the `.ts` files directly, so use only erasable syntax: no enums, no constructor parameter properties. Write imports with the `.ts` extension.
- **No SQL outside `src/db.ts`.**
- **No secrets in logs.** Never log a request body, tool arguments, a token or an upstream error body. `console.error` gets an error name and a short message only.
- **Credentials are encrypted.** Every app credential is encrypted with AES-GCM, using the account id as associated data. Claude's tokens are stored only as SHA-256 hashes.
- **One road to each API.** Provider APIs are reached only through `CallCtx.api`, or a helper built on it, so refresh, 401, 429 and 5xx handling stay in one place.
- **Other people's words are data.** Content written by other people, such as email bodies, messages and documents, goes through `untrusted()`.
- **Nothing sends.** Write tools never accept `account: "all"`. Switchboard has no tool that sends, posts or deletes; adding one needs an ADR and a per-app switch to turn it on.
- **Every tool has tests** in `test/providers.test.ts`, against a scripted `fetch`.
- **Docs change with the code.** A decision that changes how Switchboard works gets an ADR in `docs/adr/`.
- **Ask before adding a dependency.** Open an issue first.

## Adding an app

1. Create `src/providers/<app>.ts` exporting a `Provider`. Copy `linear.ts` for an app that uses an API key, or `slack.ts` for one that uses OAuth.
2. Add it to `PROVIDERS` in `src/providers/index.ts`.
3. Add its tests to `test/providers.test.ts`.
4. Add its setup guide to `src/guides.ts`, then run `npm run docs`. A test fails if `docs/providers.md` is out of date.
5. For an OAuth app, add its client ID and secret to `src/config.ts`, `.env.example` and the `WORKER_SECRETS` list in `src/cli.ts`.

Nothing else changes: the admin page, the MCP tool list and the docs all read from `PROVIDERS`.

Write the app's `about` for Claude: every new chat starts with it, so it says what the tools are for and which to reach for first. Keep the list small: a few curated tools for what people do daily, and one `<app>_read` and `<app>_write` pair for everything else. A test fails when the introduction or one tool grows too long, because every chat pays for both.

## Adding a tool to an existing app

Add a `tool({ ... })` to the app's `tools` list. Give it a zod `input`, a description written for Claude, and `kind: 'read'`. Set `allAccounts: true` if searching every account at once makes sense. Wrap text other people wrote in `untrusted()`, and add a test.

## Changing the database

Add a new numbered file to `migrations/`, never edit an old one. `npm run dev:node` applies it locally, and `npm run deploy` applies it on Cloudflare.

## Reporting a security problem

Please don't open a public issue. See [SECURITY.md](SECURITY.md).
