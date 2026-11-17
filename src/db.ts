// Every SQL statement in Switchboard lives in this file.
import { decrypt, encrypt, type Keys } from './crypto.ts';

type Param = string | number | null;

/** The small slice of a SQLite driver Switchboard needs. D1 and node:sqlite each get an adapter. */
export interface Db {
  all<T>(sql: string, ...params: Param[]): Promise<T[]>;
  run(sql: string, ...params: Param[]): Promise<number>; // rows changed
}

export async function first<T>(db: Db, sql: string, ...params: Param[]): Promise<T | undefined> {
  return (await db.all<T>(sql, ...params))[0];
}

// ---------- accounts and credentials ----------

export interface Account {
  id: string;
  provider: string;
  label: string;
  external_id: string;
  display_name: string;
  status: 'active' | 'needs_reauth';
  scopes: string;
  created_at: number;
}

export function listAccounts(db: Db, provider?: string): Promise<Account[]> {
  return provider
    ? db.all<Account>('SELECT * FROM accounts WHERE provider = ? ORDER BY label', provider)
    : db.all<Account>('SELECT * FROM accounts ORDER BY provider, label');
}

export function getAccount(db: Db, id: string): Promise<Account | undefined> {
  return first<Account>(db, 'SELECT * FROM accounts WHERE id = ?', id);
}

export function findAccount(db: Db, provider: string, label: string): Promise<Account | undefined> {
  return first<Account>(
    db,
    'SELECT * FROM accounts WHERE provider = ? AND label = ? COLLATE NOCASE',
    provider,
    label,
  );
}

export function findAccountByExternalId(db: Db, provider: string, externalId: string) {
  return first<Account>(
    db,
    'SELECT * FROM accounts WHERE provider = ? AND external_id = ?',
    provider,
    externalId,
  );
}

/** The secret material for one account. Its shape depends on the provider. */
export interface Credential {
  access_token?: string;
  refresh_token?: string;
  api_key?: string;
  expires_at?: number; // ms
}

export async function saveAccount(
  db: Db,
  keys: Keys,
  a: Omit<Account, 'created_at' | 'status'>,
  kind: 'oauth2' | 'api_key',
  cred: Credential,
): Promise<void> {
  const now = Date.now();
  await db.run(
    `INSERT INTO accounts (id, provider, label, external_id, display_name, status, scopes, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
     ON CONFLICT (id) DO UPDATE SET label = excluded.label, display_name = excluded.display_name,
       status = 'active', scopes = excluded.scopes`,
    a.id,
    a.provider,
    a.label,
    a.external_id,
    a.display_name,
    a.scopes,
    now,
  );
  const { ciphertext, iv } = await encrypt(keys, JSON.stringify(cred), a.id);
  await db.run(
    `INSERT INTO credentials (account_id, kind, ciphertext, iv, key_version, expires_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (account_id) DO UPDATE SET kind = excluded.kind, ciphertext = excluded.ciphertext,
       iv = excluded.iv, expires_at = excluded.expires_at, refresh_lock_until = NULL, updated_at = excluded.updated_at`,
    a.id,
    kind,
    ciphertext,
    iv,
    cred.expires_at ?? null,
    now,
  );
}

export async function readCredential(db: Db, keys: Keys, accountId: string): Promise<Credential | undefined> {
  const row = await first<{ ciphertext: string; iv: string }>(
    db,
    'SELECT ciphertext, iv FROM credentials WHERE account_id = ?',
    accountId,
  );
  if (!row) return undefined;
  return JSON.parse(await decrypt(keys, row.ciphertext, row.iv, accountId)) as Credential;
}

export async function updateCredential(
  db: Db,
  keys: Keys,
  accountId: string,
  cred: Credential,
): Promise<void> {
  const { ciphertext, iv } = await encrypt(keys, JSON.stringify(cred), accountId);
  await db.run(
    `UPDATE credentials SET ciphertext = ?, iv = ?, expires_at = ?, refresh_lock_until = NULL, updated_at = ?
     WHERE account_id = ?`,
    ciphertext,
    iv,
    cred.expires_at ?? null,
    Date.now(),
    accountId,
  );
}

/** Takes the per-account refresh lease. Only one caller wins it, across every Worker instance. */
export async function takeRefreshLease(db: Db, accountId: string, ms: number): Promise<boolean> {
  const now = Date.now();
  const changed = await db.run(
    `UPDATE credentials SET refresh_lock_until = ?
     WHERE account_id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)`,
    now + ms,
    accountId,
    now,
  );
  return changed === 1;
}

export async function releaseRefreshLease(db: Db, accountId: string): Promise<void> {
  await db.run('UPDATE credentials SET refresh_lock_until = NULL WHERE account_id = ?', accountId);
}

export async function setAccountStatus(db: Db, id: string, status: Account['status']): Promise<void> {
  await db.run('UPDATE accounts SET status = ? WHERE id = ?', status, id);
}

export async function renameAccount(db: Db, id: string, label: string): Promise<void> {
  await db.run('UPDATE accounts SET label = ? WHERE id = ?', label, id);
}

export async function deleteAccount(db: Db, id: string): Promise<void> {
  await db.run('DELETE FROM credentials WHERE account_id = ?', id);
  await db.run('DELETE FROM accounts WHERE id = ?', id);
}

// ---------- pending provider connections ----------

export async function savePending(
  db: Db,
  p: { state_hash: string; provider: string; label: string; verifier: string; expires_at: number },
): Promise<void> {
  await db.run('DELETE FROM pending_connections WHERE expires_at < ?', Date.now());
  await db.run(
    'INSERT INTO pending_connections (state_hash, provider, label, verifier, expires_at) VALUES (?, ?, ?, ?, ?)',
    p.state_hash,
    p.provider,
    p.label,
    p.verifier,
    p.expires_at,
  );
}

/** Reads and deletes in one statement, so a state value works once. */
export function takePending(db: Db, stateHash: string) {
  return first<{ provider: string; label: string; verifier: string; expires_at: number }>(
    db,
    'DELETE FROM pending_connections WHERE state_hash = ? RETURNING provider, label, verifier, expires_at',
    stateHash,
  );
}

// ---------- OAuth server: clients, codes, tokens ----------

export interface OAuthClient {
  client_id: string;
  redirect_uris: string[];
  name: string;
}

export async function saveClient(db: Db, c: OAuthClient): Promise<void> {
  await db.run(
    'INSERT INTO oauth_clients (client_id, redirect_uris, name, created_at) VALUES (?, ?, ?, ?)',
    c.client_id,
    JSON.stringify(c.redirect_uris),
    c.name,
    Date.now(),
  );
}

export async function getClient(db: Db, clientId: string): Promise<OAuthClient | undefined> {
  const row = await first<{ client_id: string; redirect_uris: string; name: string }>(
    db,
    'SELECT client_id, redirect_uris, name FROM oauth_clients WHERE client_id = ?',
    clientId,
  );
  return row && { ...row, redirect_uris: JSON.parse(row.redirect_uris) as string[] };
}

export async function saveCode(
  db: Db,
  c: {
    code_hash: string;
    client_id: string;
    redirect_uri: string;
    code_challenge: string;
    expires_at: number;
  },
): Promise<void> {
  await db.run('DELETE FROM oauth_codes WHERE expires_at < ?', Date.now());
  await db.run(
    'INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)',
    c.code_hash,
    c.client_id,
    c.redirect_uri,
    c.code_challenge,
    c.expires_at,
  );
}

/** Reads and deletes in one statement, so a code works once even under parallel requests. */
export function takeCode(db: Db, codeHash: string) {
  return first<{ client_id: string; redirect_uri: string; code_challenge: string; expires_at: number }>(
    db,
    'DELETE FROM oauth_codes WHERE code_hash = ? RETURNING client_id, redirect_uri, code_challenge, expires_at',
    codeHash,
  );
}

export async function saveToken(
  db: Db,
  t: {
    token_hash: string;
    kind: 'access' | 'refresh';
    client_id: string;
    family_id: string;
    expires_at: number;
  },
): Promise<void> {
  await db.run(
    'INSERT INTO oauth_tokens (token_hash, kind, client_id, family_id, expires_at) VALUES (?, ?, ?, ?, ?)',
    t.token_hash,
    t.kind,
    t.client_id,
    t.family_id,
    t.expires_at,
  );
}

export function getToken(db: Db, tokenHash: string, kind: 'access' | 'refresh') {
  return first<{ client_id: string; family_id: string; expires_at: number; revoked_at: number | null }>(
    db,
    'SELECT client_id, family_id, expires_at, revoked_at FROM oauth_tokens WHERE token_hash = ? AND kind = ?',
    tokenHash,
    kind,
  );
}

/** Marks a refresh token used. Returns false if it was already used, which signals token theft. */
export async function useRefreshToken(db: Db, tokenHash: string): Promise<boolean> {
  return (
    (await db.run(
      "UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND kind = 'refresh' AND revoked_at IS NULL",
      Date.now(),
      tokenHash,
    )) === 1
  );
}

export async function revokeFamily(db: Db, familyId: string): Promise<void> {
  await db.run(
    'UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL',
    Date.now(),
    familyId,
  );
}

export async function revokeAllTokens(db: Db): Promise<void> {
  await db.run('DELETE FROM oauth_tokens');
  await db.run('DELETE FROM oauth_codes');
}

export async function pruneTokens(db: Db): Promise<void> {
  await db.run('DELETE FROM oauth_tokens WHERE expires_at < ?', Date.now());
}

// ---------- audit log and settings ----------

export async function audit(
  db: Db,
  e: { tool: string; account_id: string | null; ok: boolean; error_code: string | null; duration_ms: number },
): Promise<void> {
  await db.run(
    'INSERT INTO audit_log (ts, tool, account_id, ok, error_code, duration_ms) VALUES (?, ?, ?, ?, ?, ?)',
    Date.now(),
    e.tool,
    e.account_id,
    e.ok ? 1 : 0,
    e.error_code,
    e.duration_ms,
  );
}

export function recentAudit(db: Db, limit = 200) {
  return db.all<{
    ts: number;
    tool: string;
    label: string | null;
    provider: string | null;
    ok: number;
    error_code: string | null;
    duration_ms: number;
  }>(
    `SELECT l.ts, l.tool, a.label, a.provider, l.ok, l.error_code, l.duration_ms
     FROM audit_log l LEFT JOIN accounts a ON a.id = l.account_id ORDER BY l.id DESC LIMIT ?`,
    limit,
  );
}

// ---------- moving accounts between runtimes ----------

/** Every account and its credential as SQL that replaces the accounts on the other side.
 * Credentials stay encrypted, so the file is safe at rest; both sides must share MASTER_KEY. */
export async function exportSql(db: Db): Promise<string> {
  const lit = (v: unknown) =>
    v === null || v === undefined
      ? 'NULL'
      : typeof v === 'number'
        ? String(v)
        : `'${String(v).replace(/'/g, "''")}'`;
  const rows = (table: string, cols: string[], list: Record<string, unknown>[]) =>
    list.map(
      (r) => `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => lit(r[c])).join(', ')});`,
    );
  const accountCols = [
    'id',
    'provider',
    'label',
    'external_id',
    'display_name',
    'status',
    'scopes',
    'created_at',
  ];
  const credCols = ['account_id', 'kind', 'ciphertext', 'iv', 'key_version', 'expires_at', 'updated_at'];
  return [
    'DELETE FROM credentials;',
    'DELETE FROM accounts;',
    ...rows('accounts', accountCols, await db.all('SELECT * FROM accounts')),
    ...rows('credentials', credCols, await db.all('SELECT * FROM credentials')),
  ].join('\n');
}
