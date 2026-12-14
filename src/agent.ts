// The JSON API the owner's Mac calls (mac/CONTRACT.md): the menu-bar app's state, mode and approvals, and the
// browser jobs it runs. The Mac signs in with a device key from "Pair a Mac"; only its SHA-256 is stored.
import type { Context, Hono } from 'hono';
import type { AppEnv } from './app.ts';
import type { Env } from './config.ts';
import { randomToken, sha256 } from './crypto.ts';
import * as repo from './db.ts';
import { fileType, findFile, MAX_FILE_BYTES } from './files.ts';
import { runApproved } from './mcp.ts';
import { providerById } from './providers/index.ts';
import { ToolError } from './providers/kit.ts';
import { markBlocked } from './providers/limits.ts';
import { startSession } from './session.ts';

const MAX_WAIT_S = 25;
const POLL_MS = 2000;

/** Records the owner's decision, then runs an approved change straight away. Mac jobs are queued, not awaited. */
export async function decide(
  env: Env,
  id: string,
  approve: boolean,
): Promise<'approved' | 'denied' | 'expired'> {
  if (!(await repo.decideApproval(env.db, id, approve ? 'approved' : 'denied'))) return 'expired';
  if (approve) await runApproved(env, id, 0);
  return approve ? 'approved' : 'denied';
}

export async function agentState(env: Env) {
  const [mode, accounts, approvals] = await Promise.all([
    repo.getMode(env.db),
    repo.listAccounts(env.db),
    repo.pendingApprovals(env.db),
  ]);
  const app = (id: string) => providerById(id)?.displayName ?? id;
  return {
    mode,
    admin_url: `${env.config.PUBLIC_URL}/admin`,
    accounts: accounts.map((a) => ({
      id: a.id,
      app: app(a.provider),
      provider: a.provider,
      label: a.label,
      name: a.display_name,
      ...(providerById(a.provider)?.auth.kind === 'browser' ? { username: a.external_id } : {}),
      status: a.status,
    })),
    approvals: approvals.map((p) => ({
      id: p.id,
      created_at: p.created_at,
      expires_at: p.expires_at,
      app: app(p.provider),
      account: p.label,
      account_name: p.display_name,
      action: p.action,
      summary: p.summary,
      details: p.details,
    })),
  };
}

async function device(c: Context<AppEnv>): Promise<boolean> {
  const m = /^Bearer (sbd_[A-Za-z0-9_-]{20,100})$/.exec(c.req.header('Authorization') ?? '');
  return !!m && repo.touchDevice(c.var.env.db, await sha256(m[1] as string));
}

async function body(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  try {
    const b = await c.req.json();
    return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function agentRoutes(app: Hono<AppEnv>): void {
  app.use('/agent/*', async (c, next) => {
    if (!(await device(c))) return c.json({ error: 'unauthorized' }, 401);
    await next();
  });

  app.get('/agent/state', async (c) => c.json(await agentState(c.var.env)));

  // Signs the Mac app's own window in to the admin pages, so the owner types no password there. The cookie lasts 12
  // hours; unpairing the Mac stops it from getting another.
  app.post('/agent/session', async (c) => {
    await startSession(c, c.var.env);
    return c.json({ ok: true });
  });

  app.post('/agent/mode', async (c) => {
    const mode = (await body(c)).mode as repo.Mode;
    if (!repo.MODES.includes(mode))
      return c.json({ error: 'mode must be auto, chat, ask or read_only' }, 400);
    await repo.setMode(c.var.env.db, mode);
    return c.json({ mode });
  });

  app.post('/agent/approvals/:id', async (c) => {
    const d = (await body(c)).decision;
    if (d !== 'approve' && d !== 'deny') return c.json({ error: 'decision must be approve or deny' }, 400);
    return c.json({ status: await decide(c.var.env, c.req.param('id'), d === 'approve') });
  });

  app.get('/agent/jobs', async (c) => {
    const env = c.var.env;
    // The Mac reports its time zone, so active hours mean the owner's local hours.
    const tz = c.req.query('tz');
    if (tz && tz.length < 64 && tz !== (await repo.getSetting(env.db, 'timezone'))) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        await repo.setSetting(env.db, 'timezone', tz);
      } catch {
        // not a real time zone: ignore
      }
    }
    const wait = Math.min(Math.max(Number(c.req.query('wait') ?? 0) || 0, 0), MAX_WAIT_S) * 1000;
    const deadline = Date.now() + wait;
    for (;;) {
      const job = await repo.takeJob(env.db, env.keys);
      if (job) {
        const a = await repo.getAccount(env.db, job.account_id);
        if (!a) {
          await repo.finishJob(env.db, env.keys, job.id, false, { error: 'account removed' });
          continue;
        }
        return c.json({ job: { ...job, username: a.external_id } });
      }
      if (Date.now() + POLL_MS > deadline) return c.json({ job: null });
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  });

  app.post('/agent/jobs/:id', async (c) => {
    const env = c.var.env;
    const b = await body(c);
    const id = c.req.param('id');
    const ok = b.ok === true;
    const result = ok
      ? (b.result ?? {})
      : {
          error: String(b.error ?? 'failed').slice(0, 300),
          code: typeof b.code === 'string' ? b.code : undefined,
        };
    const job = await repo.jobOutcome(env.db, env.keys, id);
    if (!job || !(await repo.finishJob(env.db, env.keys, id, ok, result)))
      return c.json({ error: 'no running job has that id' }, 404);
    if (!ok && b.code === 'needs_login') await repo.setAccountStatus(env.db, job.account_id, 'needs_login');
    if (!ok && b.code === 'blocked') await markBlocked(env, job.account_id);
    return c.json({ ok: true });
  });

  // Streams a file a waiting job needs, from the app that holds it.
  app.get('/agent/media/:id', async (c) => {
    const env = c.var.env;
    const m = await repo.activeMedia(env.db, c.req.param('id'));
    if (!m) return c.json({ error: 'not found' }, 404);
    try {
      const { file } = await findFile(env, m.file);
      return new Response((await file.open()).body, { headers: { 'Content-Type': file.type } });
    } catch (e) {
      return c.json({ error: e instanceof ToolError ? e.message : 'download failed' }, 502);
    }
  });

  // Keeps a picture the Mac read from a chat for a day, so Claude can look at it.
  app.post('/agent/files', async (c) => {
    const env = c.var.env;
    const length = Number(c.req.header('Content-Length') ?? 0);
    if (!length || length > MAX_FILE_BYTES) return c.json({ error: 'too large or empty' }, 413);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_FILE_BYTES) return c.json({ error: 'too large or empty' }, 413);
    const id = randomToken(16);
    const name = (c.req.query('name') ?? 'file').slice(0, 200);
    const type = fileType(name, c.req.header('Content-Type'));
    await repo.saveUpload(env.db, env.keys, { id, name, type, bytes });
    return c.json({ file: `upload:${id}` });
  });

  // The second path is the one Mac apps built before LinkedIn call.
  app.on('POST', ['/agent/accounts/:id/status', '/agent/instagram/:id/status'], async (c) => {
    const env = c.var.env;
    const status = (await body(c)).status;
    const a = await repo.getAccount(env.db, c.req.param('id') ?? '');
    if (!a || providerById(a.provider)?.auth.kind !== 'browser')
      return c.json({ error: 'no account run by the Mac has that id' }, 404);
    if (status !== 'active' && status !== 'needs_login')
      return c.json({ error: 'status must be active or needs_login' }, 400);
    await repo.setAccountStatus(env.db, a.id, status);
    return c.json({ ok: true });
  });
}
