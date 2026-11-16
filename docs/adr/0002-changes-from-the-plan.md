# 0002: Where the build differs from the plan, and why

Date: 2026-11-16 · Status: accepted

The plan (the PDF in the repository root) is the reference. These are the deliberate differences, each made to remove a part or to match a fact checked against live docs.

| Plan said | Built | Why |
|---|---|---|
| Custom hostname such as `mcp.yourdomain.com` | `switchboard.<subdomain>.workers.dev` | The owner has no domain. Workers gives a free one. Cost: moving to the local runtime changes the URL, so the connector is re-added once. Adding a domain later needs no code change: set `PUBLIC_URL`. |
| Admin password hashed with PBKDF2 at 600k iterations, plus a 15-minute lockout after 10 failures | `cli setup` generates a 32-character random password, stored as a single SHA-256 | PBKDF2 at 600k takes far longer than the Workers free plan's 10 ms CPU budget. A slow hash only protects weak, human-chosen passwords. A 144-bit random password can't be guessed, so the lockout would prevent nothing and would let anyone lock the owner out. |
| Drizzle ORM and drizzle-kit | Plain SQL in `src/db.ts` over a two-method `Db` interface, with D1 and `node:sqlite` adapters; migrations are `.sql` files | Same single-file rule ("no SQL outside db.ts") with two fewer dependencies. `wrangler d1 migrations apply` runs the same files on Workers; `openSqlite` runs them on Node. |
| `better-sqlite3` or libsql on Node | `node:sqlite` (built into Node 22.5+) | No native build step, no dependency. |
| Vitest, msw and `@cloudflare/vitest-pool-workers` | `node:test` with a scripted `fetch`, plus `scripts/smoke.ts` against the deployed Worker | No test dependencies. Provider tools receive `fetch` through `Env`, so tests swap it without request interception. The Workers runtime is tested for real by the smoke script. |
| `tsx` for the Node runtime | Node runs the `.ts` files directly (type stripping, Node 22.18+) | One fewer tool. TypeScript's `erasableSyntaxOnly` keeps the code compatible. |
| Client ID Metadata Documents "if claude.ai prefers them" | Dynamic Client Registration only | Claude's docs say Claude uses CIMD only when the server advertises it, and otherwise uses DCR. DCR alone covers claude.ai, Desktop, mobile and Claude Code. |
| Redirect allowlist: claude.ai, "the claude.com equivalent", localhost | `https://claude.ai/api/mcp/auth_callback` plus any loopback address on any port, plus `EXTRA_REDIRECT_URIS` | Claude's docs list only the claude.ai callback for hosted apps, and require port-agnostic loopback matching for Claude Code (RFC 8252 §7.3). |
| `drive_read_file` reads small PDFs | PDFs are reported as unsupported, with their link | Extracting PDF text needs a large library that would not fit the Workers CPU budget. |
| A `settings` table for per-app write permissions | Not built | v1 has no write tools, so there is nothing to switch. It arrives with the first write tool. |

## Measured on the deployed Worker

On 2026-11-16, with real Gmail, Drive and Calendar data, ordinary calls used 2 to 13 ms of CPU. The heaviest call measured, a 200,000-character Gmail thread, used 20 ms. Cloudflare's docs say an isolate tolerates occasional overruns, but a Worker that exceeds the limit consistently is stopped with error 1102. If that happens, run Switchboard on your own computer, or move to Workers Paid at $5 a month. Tool output is already trimmed with `max_chars`.

Every external `fetch` counts toward the free plan's 50 subrequests per call, so `gmail_search` returns at most 20 results per account.
