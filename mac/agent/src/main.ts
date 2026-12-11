// Switchboard Mac agent. `node src/main.ts` runs jobs; `node src/main.ts login <account_id>` signs an account in.
import { createApi } from './api.ts';
import { createBrowserDriver } from './browser.ts';
import { createRunner } from './jobs.ts';
import { login } from './login.ts';
import { pidAlive } from './paths.ts';
import { fileStore } from './store.ts';

const url = process.env.SWITCHBOARD_URL;
const token = process.env.SWITCHBOARD_TOKEN;
if (!url || !token) {
  console.error('SWITCHBOARD_URL and SWITCHBOARD_TOKEN are required');
  process.exit(2);
}
const api = createApi(url, token);
const [cmd, arg] = process.argv.slice(2);

if (cmd === 'login') {
  if (!arg) {
    console.error('usage: main.ts login <account_id>');
    process.exit(2);
  }
  try {
    await login(arg, api);
  } catch (e) {
    console.error(`login failed: ${(e instanceof Error ? e.message : 'error').split('\n')[0]}`);
    process.exit(1);
  }
} else {
  const driver = createBrowserDriver();
  const runner = createRunner({ api, driver, store: fileStore });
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
  await driver.close();
}
