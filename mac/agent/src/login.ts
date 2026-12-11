// `login <account_id>`: opens a visible Chrome on the account's profile at the Instagram login page,
// waits for the sessionid cookie (or for the window to close), then tells the Worker.
import { chromium } from 'playwright-core';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { Api } from './api.ts';
import { IG, launchOptions, chromeHoldsProfile } from './browser.ts';
import { ROOT, loginLockFile, profileDir } from './paths.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function login(accountId: string, api: Api, log: (l: string) => void = console.error): Promise<void> {
  const dir = profileDir(accountId);
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(dir, { recursive: true });
  const lock = loginLockFile(accountId);
  writeFileSync(lock, String(process.pid)); // tells the running agent to leave this profile alone
  const onTerm = () => {
    rmSync(lock, { force: true });
    process.exit(143);
  };
  process.once('SIGTERM', onTerm);
  try {
    // The agent closes its own Chrome shortly after its last action; wait for that.
    for (let i = 0; chromeHoldsProfile(accountId); i++) {
      if (i === 0) log('waiting for the agent to release this profile');
      if (i > 120) throw new Error('the profile is still in use by another Chrome');
      await sleep(1000);
    }
    const ctx = await chromium.launchPersistentContext(dir, launchOptions());
    let closed = false;
    ctx.on('close', () => { closed = true; });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(`${IG}/accounts/login/`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.bringToFront().catch(() => {});

    let signedIn = false;
    const deadline = Date.now() + 15 * 60_000;
    while (!closed && Date.now() < deadline) {
      const has = await ctx.cookies(IG).then((cs) => cs.some((c) => c.name === 'sessionid' && c.value)).catch(() => false);
      if (has) { signedIn = true; break; }
      await sleep(1500);
    }
    if (signedIn && !closed) {
      await sleep(5000); // let Instagram finish writing its cookies before the profile is saved
      await ctx.close().catch(() => {});
    }
    await api.postStatus(accountId, signedIn ? 'active' : 'needs_login');
    log(signedIn ? 'signed in' : 'window closed without signing in');
  } finally {
    rmSync(lock, { force: true });
  }
}
