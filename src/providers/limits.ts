// Recommended limits for social accounts driven by the Mac: a daily cap and a random gap per kind of action,
// active hours, and a pause after the site blocks the account. They are advice: the owner can push through.
import type { Env } from '../config.ts';
import * as repo from '../db.ts';
import type { Provider } from './kit.ts';

export interface ActionLimit {
  perDay: number;
  /** Minutes between two actions of this kind; each gap is picked at random in this range. */
  gapMin: number;
  gapMax: number;
}

export interface Limits {
  actions: Record<string, ActionLimit>;
  /** Local hours [start, end) when actions may run, in `timezone`. */
  hours: [number, number];
  /** Hours to hold back after the site showed a block or challenge. */
  pauseHours: number;
}

/** Instagram's recommended defaults. Instagram publishes no limits; these are conservative community practice. */
export const INSTAGRAM_LIMITS: Limits = {
  actions: {
    send_dm: { perDay: 10, gapMin: 4, gapMax: 8 },
    like_post: { perDay: 30, gapMin: 1, gapMax: 3 },
    comment: { perDay: 15, gapMin: 3, gapMax: 6 },
    post: { perDay: 3, gapMin: 60, gapMax: 120 },
    reel: { perDay: 2, gapMin: 60, gapMax: 120 },
    story: { perDay: 10, gapMin: 10, gapMax: 20 },
    repost: { perDay: 5, gapMin: 30, gapMax: 60 },
  },
  hours: [9, 21],
  pauseHours: 48,
};

/** LinkedIn publishes none either. Invitations are the risky part: people report about 100 a week as the ceiling. */
export const LINKEDIN_LIMITS: Limits = {
  actions: {
    li_connect: { perDay: 12, gapMin: 5, gapMax: 15 },
    li_send_dm: { perDay: 20, gapMin: 3, gapMax: 7 },
    li_comment: { perDay: 15, gapMin: 3, gapMax: 8 },
    li_like_post: { perDay: 30, gapMin: 1, gapMax: 3 },
    li_post: { perDay: 2, gapMin: 60, gapMax: 120 },
    li_repost: { perDay: 3, gapMin: 30, gapMax: 60 },
    li_accept_invite: { perDay: 30, gapMin: 1, gapMax: 3 },
  },
  hours: [8, 20],
  pauseHours: 72,
};

export const ACTION_NAMES: Record<string, string> = {
  send_dm: 'DMs',
  like_post: 'likes',
  comment: 'comments',
  post: 'posts',
  reel: 'reels',
  story: 'stories',
  repost: 'reposts',
  li_connect: 'invitations',
  li_send_dm: 'messages',
  li_comment: 'comments',
  li_like_post: 'likes',
  li_post: 'posts',
  li_repost: 'reposts',
  li_accept_invite: 'accepted invitations',
};

const key = (accountId: string) => `limits:${accountId}`;
const blockedKey = (accountId: string) => `blocked:${accountId}`;

export async function limitsFor(env: Env, accountId: string, defaults: Limits): Promise<Limits> {
  const raw = await repo.getSetting(env.db, key(accountId));
  if (!raw) return defaults;
  try {
    const saved = JSON.parse(raw) as Partial<Limits>;
    return {
      actions: { ...defaults.actions, ...saved.actions },
      hours: saved.hours ?? defaults.hours,
      pauseHours: saved.pauseHours ?? defaults.pauseHours,
    };
  } catch {
    return defaults;
  }
}

export async function saveLimits(env: Env, accountId: string, limits: Limits | null): Promise<void> {
  await repo.setSetting(env.db, key(accountId), limits && JSON.stringify(limits));
}

export async function markBlocked(env: Env, accountId: string): Promise<void> {
  await repo.setSetting(env.db, blockedKey(accountId), String(Date.now()));
}

export async function timezone(env: Env): Promise<string> {
  return (await repo.getSetting(env.db, 'timezone')) ?? 'UTC';
}

const localHour = (ms: number, tz: string) =>
  Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(ms));

export const localTime = (ms: number, tz: string) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(ms);

/** The first moment at or after `ms` that falls inside the active hours. */
function nextActive(ms: number, [start, end]: [number, number], tz: string): number {
  if (start === 0 && end >= 24) return ms;
  let t = ms;
  for (let i = 0; i < 24 * 4 + 1; i++) {
    const h = localHour(t, tz);
    if (start <= end ? h >= start && h < end : h >= start || h < end) return t;
    t = (Math.floor(t / 900_000) + 1) * 900_000; // the next quarter hour
  }
  return ms;
}

export interface Plan {
  /** When the action may run. */
  runAt: number;
  /** Plain-words reasons it is over the recommended limits; empty when within them. */
  over: string[];
  /** Plain-words note on spacing, such as "Runs about 6 min after the last DM". */
  spacing?: string;
}

/** Works out when an action should run and whether it breaks a recommended limit. */
export async function plan(
  env: Env,
  accountId: string,
  op: string,
  provider: Provider,
  now = Date.now(),
): Promise<Plan> {
  if (provider.auth.kind !== 'browser') return { runAt: now, over: [] };
  const limits = await limitsFor(env, accountId, provider.auth.limits);
  const a = limits.actions[op];
  if (!a) return { runAt: now, over: [] };
  const tz = await timezone(env);
  const name = ACTION_NAMES[op] ?? op;
  const over: string[] = [];
  const stats = await repo.jobStats(env.db, accountId, op, now - 24 * 3600_000);
  if (stats.count >= a.perDay)
    over.push(
      `This would be ${name} number ${stats.count + 1} in 24 hours; the recommended limit is ${a.perDay}.`,
    );
  const blockedAt = Number((await repo.getSetting(env.db, blockedKey(accountId))) ?? 0);
  if (blockedAt && now - blockedAt < limits.pauseHours * 3600_000)
    over.push(
      `${provider.displayName} blocked or challenged this account ${Math.round((now - blockedAt) / 3600_000)} h ago; the recommended pause is ${limits.pauseHours} h.`,
    );
  const gap = (a.gapMin + Math.random() * Math.max(a.gapMax - a.gapMin, 0)) * 60_000;
  const afterGap = Math.max(now, (stats.last ?? 0) + gap);
  const runAt = nextActive(afterGap, limits.hours, tz);
  let spacing: string | undefined;
  if (runAt > now + 30_000)
    spacing =
      runAt > afterGap
        ? `Held until ${localTime(runAt, tz)} (${tz}): active hours are ${limits.hours[0]}:00 to ${limits.hours[1]}:00.`
        : `Spaced out: runs at about ${localTime(runAt, tz)} (${tz}), ${Math.round((runAt - now) / 60_000)} min from now.`;
  return { runAt, over, spacing };
}
