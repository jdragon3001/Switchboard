// Every SQL statement in Switchboard lives in this file.
import { decrypt, decryptBytes, encrypt, encryptBytes, type Keys } from './crypto.ts';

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
  /** needs_login: an Instagram or LinkedIn account whose browser on the Mac is signed out. */
  status: 'active' | 'needs_reauth' | 'needs_login';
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

export type Mode = 'auto' | 'chat' | 'ask' | 'read_only';
export const MODES: Mode[] = ['chat', 'ask', 'auto', 'read_only'];

/** The write mode. A new install starts in "ask", so nothing changes until the owner says yes. */
export async function getMode(db: Db): Promise<Mode> {
  const row = await first<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'mode'");
  return MODES.includes(row?.value as Mode) ? (row?.value as Mode) : 'ask';
}

export async function setMode(db: Db, mode: Mode): Promise<void> {
  await db.run(
    "INSERT INTO settings (key, value) VALUES ('mode', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    mode,
  );
}

// ---------- approvals ----------

export interface Approval {
  id: string;
  account_id: string;
  tool: string;
  action: string;
  summary: string;
  details: string;
  status: 'pending' | 'approved' | 'denied' | 'running' | 'done' | 'failed';
  created_at: number;
  expires_at: number;
}

export async function createApproval(
  db: Db,
  keys: Keys,
  a: Omit<Approval, 'status' | 'created_at'> & { call: unknown },
): Promise<void> {
  const { ciphertext, iv } = await encrypt(keys, JSON.stringify(a.call), a.id);
  await db.run('DELETE FROM approvals WHERE created_at < ?', Date.now() - 7 * 24 * 3600_000);
  await db.run(
    `INSERT INTO approvals (id, account_id, tool, call_ciphertext, call_iv, action, summary, details, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    a.id,
    a.account_id,
    a.tool,
    ciphertext,
    iv,
    a.action,
    a.summary,
    a.details,
    Date.now(),
    a.expires_at,
  );
}

export function getApproval(db: Db, id: string): Promise<Approval | undefined> {
  return first<Approval>(
    db,
    'SELECT id, account_id, tool, action, summary, details, status, created_at, expires_at FROM approvals WHERE id = ?',
    id,
  );
}

export type PendingApproval = Approval & { label: string; provider: string; display_name: string };

export async function pendingApprovals(db: Db): Promise<PendingApproval[]> {
  return db.all<PendingApproval>(
    `SELECT p.id, p.account_id, p.tool, p.action, p.summary, p.details, p.status, p.created_at, p.expires_at,
       a.label, a.provider, a.display_name
     FROM approvals p JOIN accounts a ON a.id = p.account_id
     WHERE p.status = 'pending' AND p.expires_at >= ? ORDER BY p.created_at`,
    Date.now(),
  );
}

/** Moves a pending approval to approved or denied. Only one decision wins. */
export async function decideApproval(db: Db, id: string, decision: 'approved' | 'denied'): Promise<boolean> {
  return (
    (await db.run(
      "UPDATE approvals SET status = ? WHERE id = ? AND status = 'pending' AND expires_at >= ?",
      decision,
      id,
      Date.now(),
    )) === 1
  );
}

/** Claims an approved call to run it. Returns the call once; a second caller gets undefined. */
export async function takeApprovedCall(db: Db, keys: Keys, id: string): Promise<unknown | undefined> {
  const row = await first<{ call_ciphertext: string; call_iv: string }>(
    db,
    "UPDATE approvals SET status = 'running' WHERE id = ? AND status = 'approved' RETURNING call_ciphertext, call_iv",
    id,
  );
  return row && JSON.parse(await decrypt(keys, row.call_ciphertext, row.call_iv, id));
}

export async function finishApproval(
  db: Db,
  keys: Keys,
  id: string,
  ok: boolean,
  result: unknown,
): Promise<void> {
  const { ciphertext, iv } = await encrypt(keys, JSON.stringify(result), `${id}:result`);
  await db.run(
    'UPDATE approvals SET status = ?, result_ciphertext = ?, result_iv = ? WHERE id = ?',
    ok ? 'done' : 'failed',
    ciphertext,
    iv,
    id,
  );
}

export async function approvalResult(db: Db, keys: Keys, id: string): Promise<unknown | undefined> {
  const row = await first<{ result_ciphertext: string | null; result_iv: string | null }>(
    db,
    'SELECT result_ciphertext, result_iv FROM approvals WHERE id = ?',
    id,
  );
  if (!row?.result_ciphertext || !row.result_iv) return undefined;
  return JSON.parse(await decrypt(keys, row.result_ciphertext, row.result_iv, `${id}:result`));
}

// ---------- jobs for the Mac ----------

// The daily caps count the last 24 hours, and the activity of the last week is useful.
const JOB_KEPT_MS = 8 * 24 * 3600_000;
// The Mac gives up on a job after 20 minutes, so one still running after this was cut off.
const JOB_LOST_MS = 40 * 60_000;

export async function createJob(
  db: Db,
  keys: Keys,
  j: { id: string; account_id: string; op: string; args: unknown; not_before?: number },
): Promise<void> {
  const { ciphertext, iv } = await encrypt(keys, JSON.stringify(j.args), j.id);
  const now = Date.now();
  await db.run('DELETE FROM media WHERE created_at < ?', now - JOB_KEPT_MS);
  await db.run('DELETE FROM jobs WHERE created_at < ?', now - JOB_KEPT_MS);
  await db.run(
    'INSERT INTO jobs (id, account_id, op, args_ciphertext, args_iv, created_at, not_before) VALUES (?, ?, ?, ?, ?, ?, ?)',
    j.id,
    j.account_id,
    j.op,
    ciphertext,
    iv,
    now,
    j.not_before ?? now,
  );
}

/** How many actions of one kind an account did or has lined up since a time, and when the latest is due. */
export async function jobStats(db: Db, accountId: string, op: string, since: number) {
  const row = await first<{ n: number; last: number | null }>(
    db,
    `SELECT count(*) AS n, max(not_before) AS last FROM jobs
     WHERE account_id = ? AND op = ? AND status != 'failed' AND not_before >= ?`,
    accountId,
    op,
    since,
  );
  return { count: Number(row?.n ?? 0), last: row?.last ?? null };
}

export async function getSetting(db: Db, key: string): Promise<string | undefined> {
  return (await first<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', key))?.value;
}

export async function setSetting(db: Db, key: string, value: string | null): Promise<void> {
  if (value === null) await db.run('DELETE FROM settings WHERE key = ?', key);
  else
    await db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      key,
      value,
    );
}

/** `file` is a file id (src/files.ts), which names the account itself; the account_id column predates it. */
export async function saveMedia(db: Db, m: { id: string; job_id: string; file: string }) {
  await db.run(
    "INSERT INTO media (id, job_id, account_id, file_id, created_at) VALUES (?, ?, '', ?, ?)",
    m.id,
    m.job_id,
    m.file,
    Date.now(),
  );
}

/** A media file, only while its job is still waiting or running. */
export function activeMedia(db: Db, id: string) {
  return first<{ file: string }>(
    db,
    // Rows from before file ids hold a Drive id and its account.
    `SELECT CASE m.account_id WHEN '' THEN m.file_id ELSE 'google:' || m.account_id || ':drive/' || m.file_id END AS file
     FROM media m JOIN jobs j ON j.id = m.job_id
     WHERE m.id = ? AND j.status IN ('queued', 'running')`,
    id,
  );
}

/** Hands the oldest queued job to one Mac. A job is handed out once. One query, because the Mac's long poll repeats
 * it and Cloudflare's Free plan allows 50 per request. */
export async function takeJob(
  db: Db,
  keys: Keys,
): Promise<{ id: string; account_id: string; op: string; args: unknown } | undefined> {
  const row = await first<{
    id: string;
    account_id: string;
    op: string;
    args_ciphertext: string;
    args_iv: string;
  }>(
    db,
    `UPDATE jobs SET status = 'running', taken_at = ?
     WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND not_before <= ? AND created_at >= ? ORDER BY not_before LIMIT 1)
       AND status = 'queued'
     RETURNING id, account_id, op, args_ciphertext, args_iv`,
    Date.now(),
    Date.now(),
    Date.now() - JOB_KEPT_MS,
  );
  if (!row) return undefined;
  return {
    id: row.id,
    account_id: row.account_id,
    op: row.op,
    args: JSON.parse(await decrypt(keys, row.args_ciphertext, row.args_iv, row.id)),
  };
}

/** Drops a job nobody has taken yet. Returns false if a Mac already took it. */
export async function cancelJob(db: Db, id: string): Promise<boolean> {
  return (await db.run("DELETE FROM jobs WHERE id = ? AND status = 'queued'", id)) === 1;
}

export async function finishJob(
  db: Db,
  keys: Keys,
  id: string,
  ok: boolean,
  result: unknown,
): Promise<boolean> {
  const { ciphertext, iv } = await encrypt(keys, JSON.stringify(result), `${id}:result`);
  return (
    (await db.run(
      "UPDATE jobs SET status = ?, result_ciphertext = ?, result_iv = ? WHERE id = ? AND status = 'running'",
      ok ? 'done' : 'failed',
      ciphertext,
      iv,
      id,
    )) === 1
  );
}

export async function jobOutcome(
  db: Db,
  keys: Keys,
  id: string,
): Promise<
  { status: string; account_id: string; not_before: number; lost: boolean; result?: unknown } | undefined
> {
  const row = await first<{
    status: string;
    account_id: string;
    not_before: number;
    taken_at: number | null;
    result_ciphertext: string | null;
    result_iv: string | null;
  }>(
    db,
    'SELECT status, account_id, not_before, taken_at, result_ciphertext, result_iv FROM jobs WHERE id = ?',
    id,
  );
  if (!row) return undefined;
  const result =
    row.result_ciphertext && row.result_iv
      ? JSON.parse(await decrypt(keys, row.result_ciphertext, row.result_iv, `${id}:result`))
      : undefined;
  const lost = row.status === 'running' && Date.now() - (row.taken_at ?? 0) > JOB_LOST_MS;
  return { status: row.status, account_id: row.account_id, not_before: row.not_before, lost, result };
}

// ---------- uploaded files ----------

const UPLOAD_KEPT_MS = 24 * 3600_000;
const PART_BYTES = 1_200_000; // under D1's 2 MB a row once encoded

export interface Upload {
  id: string;
  name: string;
  type: string;
  size: number;
}

/** Keeps a file for a day. Returns false if the id was used before: an upload link works once. */
export async function saveUpload(
  db: Db,
  keys: Keys,
  u: { id: string; name: string; type: string; bytes: Uint8Array<ArrayBuffer> },
): Promise<boolean> {
  const now = Date.now();
  const old = 'SELECT id FROM uploads WHERE created_at < ?';
  await db.run(`DELETE FROM upload_parts WHERE upload_id IN (${old})`, now - UPLOAD_KEPT_MS);
  await db.run('DELETE FROM uploads WHERE created_at < ?', now - UPLOAD_KEPT_MS);
  const added = await db.run(
    'INSERT INTO uploads (id, name, type, size, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
    u.id,
    u.name,
    u.type,
    u.bytes.length,
    now,
  );
  if (added !== 1) return false;
  try {
    for (let n = 0; n * PART_BYTES < u.bytes.length; n++) {
      const part = u.bytes.slice(n * PART_BYTES, (n + 1) * PART_BYTES);
      const { ciphertext, iv } = await encryptBytes(keys, part, `${u.id}:${n}`);
      await db.run(
        'INSERT INTO upload_parts (upload_id, n, ciphertext, iv) VALUES (?, ?, ?, ?)',
        u.id,
        n,
        ciphertext,
        iv,
      );
    }
  } catch (e) {
    // Half a file is no file, and the link must work again.
    await db.run('DELETE FROM upload_parts WHERE upload_id = ?', u.id);
    await db.run('DELETE FROM uploads WHERE id = ?', u.id);
    throw e;
  }
  return true;
}

export function getUpload(db: Db, id: string): Promise<Upload | undefined> {
  return first<Upload>(
    db,
    'SELECT id, name, type, size FROM uploads WHERE id = ? AND created_at >= ?',
    id,
    Date.now() - UPLOAD_KEPT_MS,
  );
}

export async function readUpload(db: Db, keys: Keys, u: Upload): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(u.size);
  for (let n = 0; n * PART_BYTES < u.size; n++) {
    const row = await first<{ ciphertext: string; iv: string }>(
      db,
      'SELECT ciphertext, iv FROM upload_parts WHERE upload_id = ? AND n = ?',
      u.id,
      n,
    );
    if (!row) throw new Error('an uploaded file is missing a part');
    out.set(await decryptBytes(keys, row.ciphertext, row.iv, `${u.id}:${n}`), n * PART_BYTES);
  }
  return out;
}

// ---------- paired Macs ----------

export async function saveDevice(db: Db, tokenHash: string, name: string): Promise<void> {
  await db.run(
    'INSERT INTO devices (token_hash, name, created_at) VALUES (?, ?, ?)',
    tokenHash,
    name,
    Date.now(),
  );
}

export async function touchDevice(db: Db, tokenHash: string): Promise<boolean> {
  return (
    (await db.run('UPDATE devices SET last_seen_at = ? WHERE token_hash = ?', Date.now(), tokenHash)) === 1
  );
}

export function listDevices(db: Db) {
  return db.all<{ token_hash: string; name: string; created_at: number; last_seen_at: number | null }>(
    'SELECT token_hash, name, created_at, last_seen_at FROM devices ORDER BY created_at',
  );
}

export async function deleteDevice(db: Db, tokenHash: string): Promise<void> {
  await db.run('DELETE FROM devices WHERE token_hash = ?', tokenHash);
}

export async function saveAccountRow(db: Db, a: Omit<Account, 'created_at'>): Promise<void> {
  await db.run(
    `INSERT INTO accounts (id, provider, label, external_id, display_name, status, scopes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    a.id,
    a.provider,
    a.label,
    a.external_id,
    a.display_name,
    a.status,
    a.scopes,
    Date.now(),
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
