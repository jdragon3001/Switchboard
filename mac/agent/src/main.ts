// Switchboard Mac agent. `node src/main.ts` runs jobs; `node src/main.ts login <account_id> [username] [site]` signs an account in.
import { createApi } from './api.ts';
import { createBrowserDriver, INSTAGRAM } from './browser.ts';
import { createRunner } from './jobs.ts';
import { createLinkedInDriver, LINKEDIN } from './linkedin.ts';
import { login } from './login.ts';
import { pidAlive } from './paths.ts';

const url = process.env.SWITCHBOARD_URL;
const token = process.env.SWITCHBOARD_TOKEN;
if (!url || !token) {
  console.error('SWITCHBOARD_URL and SWITCHBOARD_TOKEN are required');
  process.exit(2);
}
const api = createApi(url, token);
const [cmd, arg, who, site = 'instagram'] = process.argv.slice(2);

if (cmd === 'login') {
  const at = [INSTAGRAM, LINKEDIN].find((s) => s.id === site);
  if (!arg || !at) {
    console.error('usage: main.ts login <account_id> [username] [instagram|linkedin]');
    process.exit(2);
  }
  try {
    // `login <account_id> [username]`: with a username, signing in as anyone else is rejected.
    const problem = await login(at, arg, api, who);
    if (problem) process.exit(3);
  } catch (e) {
    console.error(`login failed: ${(e instanceof Error ? e.message : 'error').split('\n')[0]}`);
    process.exit(1);
  }
} else {
  const driver = createBrowserDriver();
  const linkedin = createLinkedInDriver();
  const runner = createRunner({ api, driver, linkedin, baseUrl: url, token });
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  // The menu-bar app sets this so a crashed or killed app does not leave an orphaned agent behind.
  const parent = Number(process.env.SWITCHBOARD_PARENT_PID);
  if (parent > 0) {
    setInterval(() => {
      if (!pidAlive(parent)) shutdown();
    }, 5000).unref();
  }
  console.error('agent running');
  await runner.loop(stop.signal);
  await Promise.all([driver.close(), linkedin.close()]);
}
