// The owner's admin session: a signed cookie, plus CSRF tokens tied to it.
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Env } from './config.ts';
import { hmac, safeEqual, sha256 } from './crypto.ts';

const COOKIE = 'sb_session';
const LIFETIME_MS = 12 * 60 * 60 * 1000;

/** The admin password is 32 random characters made by `cli setup`, so a single SHA-256 is enough:
 * nobody can guess it, and a slow hash would blow the Workers free plan's 10 ms CPU limit. */
export async function checkPassword(env: Env, password: string): Promise<boolean> {
  return safeEqual(await sha256(password), env.config.ADMIN_PASSWORD_HASH);
}

// The signature covers the password hash, so changing the password ends every session.
async function sign(env: Env, expires: number): Promise<string> {
  return hmac(env.keys, `session:${expires}:${env.config.ADMIN_PASSWORD_HASH}`);
}

export async function startSession(c: Context, env: Env): Promise<void> {
  const expires = Date.now() + LIFETIME_MS;
  setCookie(c, COOKIE, `${expires}.${await sign(env, expires)}`, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: LIFETIME_MS / 1000,
  });
}

export function endSession(c: Context): void {
  deleteCookie(c, COOKIE, { path: '/', secure: true });
}

/** Returns the cookie value when the session is valid, otherwise undefined. */
export async function currentSession(c: Context, env: Env): Promise<string | undefined> {
  const value = getCookie(c, COOKIE);
  if (!value) return undefined;
  const [exp, sig] = value.split('.');
  const expires = Number(exp);
  if (!sig || !Number.isFinite(expires) || expires < Date.now()) return undefined;
  return safeEqual(sig, await sign(env, expires)) ? value : undefined;
}

export function csrfToken(env: Env, session: string): Promise<string> {
  return hmac(env.keys, `csrf:${session}`);
}

export async function checkCsrf(env: Env, session: string, token: unknown): Promise<boolean> {
  return typeof token === 'string' && safeEqual(token, await csrfToken(env, session));
}

/** Only same-site relative paths, so the login page can't be turned into an open redirect. */
export function safeReturnTo(value: unknown): string {
  return typeof value === 'string' &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\\')
    ? value
    : '/admin';
}
