// What every provider module builds on: the Provider and Tool shapes, errors, and the call context
// that hands a tool a live token and a fetch helper.
import { z } from 'zod';
import type { Env } from '../config.ts';
import { toB64 } from '../crypto.ts';
import * as repo from '../db.ts';
import type { Limits } from './limits.ts';

export type ErrorCode =
  | 'account_not_found'
  | 'needs_reauth'
  | 'permission_disabled'
  | 'rate_limited'
  | 'upstream_error'
  | 'invalid_input'
  | 'not_supported'
  | 'mac_offline';

export class ToolError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** read: changes nothing. draft: makes a draft only the owner sees. write: changes or sends something. */
export type ToolKind = 'read' | 'draft' | 'write';

/** One line for the action, one for the summary, and the full details, all in plain words. */
export interface Preview {
  action: string;
  summary: string;
  details: string;
}

export interface ToolDef {
  name: string;
  description: string;
  /** Inputs other than `account`, which Switchboard adds itself. */
  input: z.ZodObject;
  kind: ToolKind;
  /** Required for write tools: what the owner sees before approving, and what the result repeats. */
  preview?(ctx: CallCtx, input: Record<string, unknown>): Promise<Preview>;
  /** Accepts account: "all" and runs once per account. Never set on a tool that writes. */
  allAccounts?: boolean;
  run(ctx: CallCtx, input: Record<string, unknown>): Promise<unknown>;
}

const MAX_SHOWN = 50_000;

/** A request as the owner sees it before approving. Never cut short: what is hidden could be the part that matters. */
export function inFull(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? '';
  if (text.length > MAX_SHOWN)
    throw new ToolError('invalid_input', 'That is too much for the owner to check at once. Split it up.');
  return text;
}

/** One MCP content block. */
export type Block = { type: string } & Record<string, unknown>;

/** A tool result with MCP content blocks (a picture, a PDF) ahead of its text. */
export class Shown {
  readonly blocks: Block[];
  readonly about: Record<string, unknown>;
  constructor(blocks: Block[], about: Record<string, unknown>) {
    this.blocks = blocks;
    this.about = about;
  }
}

/** A tool result that is a picture. */
export class ImageResult extends Shown {
  constructor(bytes: Uint8Array, mimeType: string, about: Record<string, unknown>) {
    super([{ type: 'image', data: toB64(bytes), mimeType }], about);
  }
}

/** A file in one of the apps. Nothing is downloaded until `open` or `small` is called. */
export interface StoredFile {
  name: string;
  type: string;
  size?: number;
  /** Where the owner sees it in the app. */
  link?: string;
  open(): Promise<Response>;
  /** A smaller picture of it, when the app makes one. */
  small?(): Promise<Response>;
  /** Drops a download that had to start just to learn what the file is. */
  close?(): void;
}

/** The id view_file and the sending tools take. */
export const fileRef = (ctx: CallCtx, id: string) => `${ctx.provider.id}:${ctx.account.id}:${id}`;

const MAX_INLINE = 1_000_000; // an approval stores the whole call in one database row
/** A file to send. `name` is always given, so the owner reads in the request what goes out. */
export const fileArg = z
  .object({
    name: z.string().min(1).max(200).describe('The name it is sent under, e.g. report.pdf.'),
    file: z.string().optional().describe('A file id from any tool here, of any app, or from upload_link.'),
    url: z
      .url({ protocol: /^https$/ })
      .optional()
      .describe('A public https link to the file.'),
    text: z.string().max(50_000).optional().describe('The file as plain text.'),
    base64: z.base64().max(MAX_INLINE).optional().describe('Only for tiny files: use upload_link instead.'),
  })
  .refine(
    (f) => [f.file, f.url, f.text, f.base64].filter((x) => x !== undefined).length === 1,
    'give exactly one of file, url, text, base64',
  );
export type FileArg = z.infer<typeof fileArg>;
export const filesArg = z
  .array(fileArg)
  .min(1)
  .max(10)
  .refine(
    (all) => all.reduce((n, f) => n + (f.text?.length ?? 0) + (f.base64?.length ?? 0), 0) <= MAX_INLINE,
    'together these files are too large to pass as text or base64; use upload_link',
  );

/** Declares a tool with its input type inferred from the schema. */
export function tool<S extends z.ZodObject>(t: {
  name: string;
  description: string;
  input: S;
  kind: ToolKind;
  allAccounts?: boolean;
  preview?(ctx: CallCtx, input: z.infer<S>): Promise<Preview>;
  run(ctx: CallCtx, input: z.infer<S>): Promise<unknown>;
}): ToolDef {
  if (t.kind === 'write' && (!t.preview || t.allAccounts))
    throw new Error(`${t.name}: a write tool needs a preview and works on one account`);
  return t as unknown as ToolDef;
}

export interface OAuthSpec {
  kind: 'oauth2';
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  /** Those of `scopes` that only some calls need. An account connected before they were added keeps working without
   * them, and only those calls say to reconnect. */
  optional?: string[];
  /** Slack names its user-token scopes `user_scope`. */
  scopeParam?: string;
  extraParams?: Record<string, string>;
  pkce: boolean;
  clientId(env: Env): string | undefined;
  clientSecret(env: Env): string | undefined;
  /** Turns a token-endpoint response into a credential. Throws ToolError on a refusal. */
  parseToken(json: Record<string, unknown>, previous?: repo.Credential): repo.Credential;
}

export interface ApiKeySpec {
  kind: 'api_key';
}

/** Signed in through a browser on the owner's Mac, which runs this app's tools as jobs. */
export interface BrowserSpec {
  kind: 'browser';
  /** Checks what the owner types for the account, such as a username, and cleans it up. */
  username: z.ZodType<string, string>;
  example: string;
  /** The username as the owner reads it. */
  show(username: string): string;
  limits: Limits;
}

export interface Provider {
  id: string;
  displayName: string;
  /** For Claude, at the start of every chat while an account is connected: what this app's tools are for, and which
   * to reach for first. One or two short sentences. */
  about: string;
  auth: OAuthSpec | ApiKeySpec | BrowserSpec;
  whoami(ctx: CallCtx): Promise<{ externalId: string; displayName: string }>;
  /** Finds a file from the part of its id after the account. */
  file?(ctx: CallCtx, id: string): Promise<StoredFile>;
  /** What Claude needs to know about one account to use it well, shown in list_accounts. */
  accountFacts?(ctx: CallCtx): Promise<Record<string, unknown>>;
  tools: ToolDef[];
}

/** What an account connected before Switchboard asked for more access lacks. */
export function missingScopes(p: Provider, a: { scopes?: string | null }): string[] {
  if (p.auth.kind !== 'oauth2') return [];
  // Google reports these three under other names.
  const has = new Set(['openid', 'email', 'profile', ...(a.scopes ?? '').split(/[\s,]+/)]);
  return p.auth.scopes.filter((s) => !has.has(s));
}

export const lessAccess = (p: Provider, label: string) =>
  new ToolError(
    'needs_reauth',
    `The ${p.displayName} account "${label}" was connected with less access than this needs. Nothing was changed. Ask the owner to open Switchboard's admin page and click Reconnect, leaving every box ticked.`,
  );

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const inflight = new Map<string, Promise<repo.Credential>>();

/** Runs one call against one account: hands out its token and refreshes it when needed. */
export class CallCtx {
  readonly env: Env;
  readonly provider: Provider;
  readonly account: Pick<repo.Account, 'id' | 'label'> & Partial<repo.Account>;
  private cred?: repo.Credential;
  /** How long a tool that hands work to the Mac waits for it. 0 queues it and returns at once. */
  jobWaitMs = 45_000;

  constructor(
    env: Env,
    provider: Provider,
    account: Pick<repo.Account, 'id' | 'label'> & Partial<repo.Account>,
    cred?: repo.Credential,
  ) {
    this.env = env;
    this.provider = provider;
    this.account = account;
    this.cred = cred;
  }

  async token(): Promise<string> {
    this.cred ??= await repo.readCredential(this.env.db, this.env.keys, this.account.id);
    if (!this.cred) throw new ToolError('needs_reauth', this.reauthMessage());
    if (this.cred.api_key) return this.cred.api_key;
    if (this.cred.expires_at && this.cred.expires_at - Date.now() < REFRESH_MARGIN_MS) await this.refresh();
    if (!this.cred.access_token) throw new ToolError('needs_reauth', this.reauthMessage());
    return this.cred.access_token;
  }

  /** Refreshes once per account at a time: within this instance through a shared promise, and
   * across Worker instances through a lease row, so parallel calls never burn a rotating refresh token. */
  async refresh(): Promise<void> {
    const key = this.account.id;
    let p = inflight.get(key);
    if (!p) {
      p = this.refreshWithLease().finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    this.cred = await p;
  }

  private async refreshWithLease(): Promise<repo.Credential> {
    const { env, account } = this;
    const auth = this.provider.auth;
    if (auth.kind !== 'oauth2') throw new ToolError('needs_reauth', this.reauthMessage());
    const before = this.cred?.expires_at;
    if (!(await repo.takeRefreshLease(env.db, account.id, 30_000))) {
      // Another instance is refreshing: wait for its result.
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const now = await repo.readCredential(env.db, env.keys, account.id);
        if (now && now.expires_at !== before) return now;
      }
      throw new ToolError('upstream_error', 'Timed out waiting for a token refresh. Try again.');
    }
    try {
      const current = (await repo.readCredential(env.db, env.keys, account.id)) ?? this.cred;
      if (!current?.refresh_token) throw new ToolError('needs_reauth', this.reauthMessage());
      const res = await env.fetch(auth.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: current.refresh_token,
          client_id: auth.clientId(env) ?? '',
          client_secret: auth.clientSecret(env) ?? '',
        }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      let next: repo.Credential;
      try {
        if (json.error === 'invalid_grant') throw new ToolError('needs_reauth', this.reauthMessage());
        if (!res.ok) throw new ToolError('upstream_error', `Token refresh failed (HTTP ${res.status})`);
        next = auth.parseToken(json, current);
      } catch (e) {
        if (e instanceof ToolError && e.code === 'needs_reauth') {
          await repo.setAccountStatus(env.db, account.id, 'needs_reauth');
        }
        throw e;
      }
      await repo.updateCredential(env.db, env.keys, account.id, next);
      return next;
    } finally {
      await repo.releaseRefreshLease(env.db, account.id);
    }
  }

  /** Refuses, before anything is tried, when the account was connected without any of these scopes. */
  needs(anyOf: string[]): void {
    const missing = missingScopes(this.provider, this.account);
    const known = this.provider.auth.kind === 'oauth2' ? this.provider.auth.scopes : [];
    const useful = anyOf.filter((s) => known.includes(s));
    if (useful.length && useful.every((s) => missing.includes(s)))
      throw lessAccess(this.provider, this.account.label);
  }

  reauthMessage(): string {
    return `The ${this.provider.displayName} account "${this.account.label}" needs to be reconnected. Ask the owner to open Switchboard's admin page and click Reconnect.`;
  }

  async markNeedsReauth(): Promise<never> {
    await repo.setAccountStatus(this.env.db, this.account.id, 'needs_reauth');
    throw new ToolError('needs_reauth', this.reauthMessage());
  }

  /**
   * Calls a provider API with this account's token. Retries a 429 once, refreshes and retries a 401
   * once, and turns any other failure into a short ToolError.
   */
  async api<T = Record<string, unknown>>(
    url: string,
    init: RequestInit & {
      auth?: (token: string) => Record<string, string>;
      as?: 'json' | 'text' | 'response';
      /** False where a 401 can mean "not yours" rather than a dead credential, such as a file link. */
      reauthOn401?: boolean;
    } = {},
  ): Promise<T> {
    const { auth, as = 'json', reauthOn401 = true, ...rest } = init;
    for (let attempt = 0; ; attempt++) {
      const token = await this.token();
      const headers = new Headers(rest.headers);
      for (const [k, v] of Object.entries(auth ? auth(token) : { Authorization: `Bearer ${token}` }))
        headers.set(k, v);
      const res = await this.env.fetch(url, { ...rest, headers });

      if (res.status === 429) {
        const wait = Number(res.headers.get('Retry-After') ?? '1');
        if (attempt === 0 && wait <= 10) {
          await new Promise((r) => setTimeout(r, Math.max(wait, 0.5) * 1000));
          continue;
        }
        throw new ToolError(
          'rate_limited',
          `${this.provider.displayName} is rate limiting requests. Wait ${wait}s and try again.`,
        );
      }
      if (res.status === 401) {
        const auth2 = this.provider.auth;
        if (attempt === 0 && auth2.kind === 'oauth2' && this.cred?.refresh_token) {
          await this.refresh();
          continue;
        }
        if (reauthOn401) return this.markNeedsReauth();
      }
      if (res.status >= 500 && attempt === 0 && (rest.method ?? 'GET') === 'GET') continue; // often transient
      if (!res.ok) {
        const detail = errorDetail(await res.text().catch(() => ''));
        const name = this.provider.displayName;
        if (res.status === 400 || res.status === 404) {
          throw new ToolError(
            'invalid_input',
            `${name} rejected the request (HTTP ${res.status}): ${detail}`,
          );
        }
        if (res.status === 403) {
          throw new ToolError('upstream_error', `${name} denied access (HTTP 403): ${detail}`);
        }
        throw new ToolError('upstream_error', `${name} returned HTTP ${res.status}: ${detail}`);
      }
      return (as === 'response' ? res : as === 'text' ? await res.text() : await res.json()) as T;
    }
  }
}

/** Pulls the human-readable message out of an API error body. */
function errorDetail(body: string): string {
  try {
    const j = JSON.parse(body) as {
      error?: { message?: string } | string;
      message?: string;
      error_description?: string;
    };
    const msg =
      typeof j.error === 'object' ? j.error?.message : (j.error_description ?? j.message ?? j.error);
    if (msg) return String(msg).slice(0, 300);
  } catch {
    // not JSON
  }
  return body.replace(/\s+/g, ' ').slice(0, 300) || 'no details';
}
