// The Worker's /agent API. The token goes only in the Authorization header and is never logged.
export interface Job {
  id: string;
  account_id: string;
  username: string;
  op: 'read_inbox' | 'read_thread' | 'send_dm' | 'like_post' | 'comment' | 'post' | 'reel' | 'story' | 'repost' | 'unlike_post' | 'undo_repost' | 'delete_comment' | 'delete_post' | 'edit_caption' | 'delete_story' | 'unsend_dm' | 'accept_request' | 'delete_request';
  args: Record<string, unknown>;
}

export type JobOutcome =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; error: string; code?: 'blocked' | 'needs_login' | 'not_supported' };

export class Unauthorized extends Error {}

export interface Api {
  nextJob(waitSeconds: number, signal?: AbortSignal): Promise<Job | null>;
  postResult(jobId: string, outcome: JobOutcome): Promise<void>;
  postStatus(accountId: string, status: 'active' | 'needs_login'): Promise<void>;
}

export function createApi(baseUrl: string, token: string, fetchImpl: typeof fetch = fetch): Api {
  const base = baseUrl.replace(/\/+$/, '');
  async function call(path: string, init: RequestInit & { timeoutMs: number }): Promise<unknown> {
    const { timeoutMs, signal, ...rest } = init;
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(base + path, {
      ...rest,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status === 401) throw new Unauthorized('unauthorized');
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${path.split('?')[0]}`);
    return res.json();
  }
  return {
    async nextJob(waitSeconds, signal) {
      const tz = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone);
      const body = (await call(`/agent/jobs?wait=${waitSeconds}&tz=${tz}`, {
        method: 'GET',
        signal,
        timeoutMs: (waitSeconds + 15) * 1000,
      })) as { job: Job | null };
      return body.job ?? null;
    },
    async postResult(jobId, outcome) {
      await call(`/agent/jobs/${encodeURIComponent(jobId)}`, {
        method: 'POST',
        body: JSON.stringify(outcome),
        timeoutMs: 15_000,
      });
    },
    async postStatus(accountId, status) {
      await call(`/agent/instagram/${encodeURIComponent(accountId)}/status`, {
        method: 'POST',
        body: JSON.stringify({ status }),
        timeoutMs: 15_000,
      });
    },
  };
}
