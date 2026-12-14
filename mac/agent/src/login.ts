// `login <account_id>`: opens a visible Chrome on the account's profile at the site's login page,
// waits for its sign-in cookie (or for the window to close), checks the signed-in username is the account's
// owner, then tells the Worker.
import { chromium } from 'playwright-core';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { Api } from './api.ts';
import { loginLockFile, profileDir } from './paths.ts';
import { chromeHoldsProfile, launchOptions, type Site } from './sessions.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Resolves to an error message when a different user signed in (or none could be found), else undefined.
export async function login(site: Site, accountId: string, api: Api, owner?: string, log: (l: string) => void = console.error): Promise<string | undefined> {
  const dir = profileDir(site.id, accountId);
  mkdirSync(dir, { recursive: true });
  const lock = loginLockFile(site.id, accountId);
  writeFileSync(lock, String(process.pid)); // tells the running agent to leave this profile alone
  const onTerm = () => {
    rmSync(lock, { force: true });
    process.exit(143);
  };
  process.once('SIGTERM', onTerm);
  try {
    // The agent closes its own Chrome shortly after its last action; wait for that.
    for (let i = 0; chromeHoldsProfile(site.id, accountId); i++) {
      if (i === 0) log('waiting for the agent to release this profile');
      if (i > 120) throw new Error('the profile is still in use by another Chrome');
      await sleep(1000);
    }
    const ctx = await chromium.launchPersistentContext(dir, launchOptions());
    let closed = false;
    ctx.on('close', () => { closed = true; });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(site.loginUrl, { waitUntil: 'domcontentloaded' }).catch(() => { /* the window stays open, so the owner can reload it */ });
    await page.bringToFront().catch(() => { /* only puts the window on top */ });

    let signedIn = false;
    const deadline = Date.now() + 15 * 60_000;
    while (!closed && Date.now() < deadline) {
      const has = await ctx.cookies(site.url).then((cs) => cs.some((c) => c.name === site.cookie && c.value)).catch(() => false);
      if (has) {
        await sleep(5000); // let the site finish writing its cookies before the profile is saved
        if (!site.signingIn?.(page.url())) { signedIn = true; break; }
      }
      await sleep(1500);
    }
    let problem: string | undefined;
    if (signedIn && !closed) {
      const expected = owner?.trim().replace(/^@/, '').toLowerCase();
      if (expected) {
        const actual = await site.signedIn(page).catch(() => undefined);
        if (!actual) problem = 'could not tell which account is signed in, so it was not accepted';
        else if (actual !== expected) problem = `signed in as ${actual}, expected ${expected}`;
        // Otherwise the next try would find the wrong person still signed in and stop at once.
        if (actual && problem) await ctx.clearCookies().catch(() => { /* the owner may have closed the window; the problem is reported either way */ });
      }
      await ctx.close().catch(() => { /* the owner may have closed it already */ });
    }
    const ok = signedIn && !problem;
    await api.postStatus(accountId, ok ? 'active' : 'needs_login');
    log(ok ? 'signed in' : problem ?? 'window closed without signing in');
    return problem;
  } finally {
    rmSync(lock, { force: true });
  }
}
