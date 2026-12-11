// Pure pacing rules: decides whether an action may run now. No I/O.
// Ported from social-mgr. The numbers are cautious guesses, not measured thresholds.

export type Kind = 'dm' | 'like';

export interface Action {
  kind: Kind;
  at: number;
  target: string;
}

export interface State {
  log: Action[];
  frozenUntil: number;
  frozenReason?: string;
}

export interface Limits {
  perDay: Record<Kind, number>;
  minGapMs: Record<Kind, number>;
  activeHours: [number, number]; // local hours, [start, end)
}

export const DEFAULT_LIMITS: Limits = {
  perDay: { dm: 10, like: 30 },
  minGapMs: { dm: 4 * 60_000, like: 45_000 },
  activeHours: [9, 21],
};

export const FREEZE_MS = 48 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
const KEEP_MS = 14 * DAY_MS;

export type Verdict = { ok: true } | { ok: false; reason: string; retryAt?: number };

export const emptyState = (): State => ({ log: [], frozenUntil: 0 });

export function frozen(state: State, now: Date): Verdict {
  if (state.frozenUntil > now.getTime()) {
    return { ok: false, reason: `frozen: ${state.frozenReason ?? 'block signal'}`, retryAt: state.frozenUntil };
  }
  return { ok: true };
}

// Whether `kind` toward `target` may run now. Unlike social-mgr, a second DM to the same person is
// allowed (the owner approves each one and may be answering a reply); a second like of one post is not.
export function check(
  state: State,
  kind: Kind,
  target: string,
  now: Date,
  limits: Limits = DEFAULT_LIMITS,
  gapJitterMs = 0,
): Verdict {
  const t = now.getTime();
  const f = frozen(state, now);
  if (!f.ok) return f;
  const hour = now.getHours();
  const [start, end] = limits.activeHours;
  if (hour < start || hour >= end) {
    const next = new Date(now);
    if (hour >= end) next.setDate(next.getDate() + 1);
    next.setHours(start, 0, 0, 0);
    return { ok: false, reason: `outside active hours ${start}:00-${end}:00`, retryAt: next.getTime() };
  }
  const mine = state.log.filter((a) => a.kind === kind);
  if (kind === 'like' && mine.some((a) => a.target === target)) {
    return { ok: false, reason: `already did ${kind} for ${target}` };
  }
  const today = mine.filter((a) => a.at > t - DAY_MS);
  const cap = limits.perDay[kind];
  if (today.length >= cap) {
    return { ok: false, reason: `daily ${kind} cap ${cap} reached`, retryAt: today[0].at + DAY_MS };
  }
  const last = mine.at(-1);
  const gap = limits.minGapMs[kind] + gapJitterMs;
  if (last && t - last.at < gap) {
    return { ok: false, reason: 'pacing gap', retryAt: last.at + gap };
  }
  return { ok: true };
}

export function record(state: State, kind: Kind, target: string, now: Date): void {
  state.log.push({ kind, target, at: now.getTime() });
  state.log = state.log.filter((a) => a.at > now.getTime() - KEEP_MS);
}

export function unrecord(state: State, kind: Kind, target: string, at: number): void {
  const i = state.log.findLastIndex((a) => a.kind === kind && a.target === target && a.at === at);
  if (i >= 0) state.log.splice(i, 1);
}

export function freeze(state: State, reason: string, now: Date): void {
  state.frozenUntil = now.getTime() + FREEZE_MS;
  state.frozenReason = reason;
}

const BLOCK_SIGNALS = [
  /try again later/i,
  /action blocked/i,
  /we restrict certain activity/i,
  /suspicious (login|activity)/i,
  /your account has been (disabled|suspended)/i,
  /confirm it'?s you/i,
  /we limit how often/i,
];

// The login page means the session is gone, which is not a block.
export function loginSignal(url: string): boolean {
  return /\/accounts\/login/.test(url);
}

export function blockSignal(url: string, pageText: string): string | null {
  if (/\/challenge\/|\/accounts\/suspended/.test(url)) return `redirected to ${new URL(url).pathname}`;
  const hit = BLOCK_SIGNALS.find((r) => r.test(pageText));
  return hit ? `page says "${pageText.match(hit)?.[0]}"` : null;
}

export function describeRetry(v: Extract<Verdict, { ok: false }>): string {
  if (!v.retryAt) return v.reason;
  const when = new Date(v.retryAt);
  return `${v.reason}; can run again at ${when.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
}
