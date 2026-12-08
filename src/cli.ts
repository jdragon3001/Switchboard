// The switchboard command line: npm run cli -- <command>
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { b64url, randomToken, sha256 } from './crypto.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');

const genKey = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

/** Sets KEY=value in .env, replacing an existing line or appending a new one. */
function setEnv(text: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  return re.test(text) ? text.replace(re, line) : `${text.trimEnd()}\n${line}\n`;
}

/** The settings the Worker reads, sent to Cloudflare as secrets. ADMIN_PASSWORD stays on this computer. */
const WORKER_SECRETS = [
  'PUBLIC_URL',
  'MASTER_KEY',
  'ADMIN_PASSWORD_HASH',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'SLACK_CLIENT_ID',
  'SLACK_CLIENT_SECRET',
  'EXTRA_REDIRECT_URIS',
];

function readEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m?.[1] && m[2]) out[m[1]] = m[2];
  }
  return out;
}

/** Creates MASTER_KEY and a random admin password once. Running it again keeps both. */
async function ensureKeys(): Promise<string> {
  if (!existsSync(envPath)) copyFileSync(join(root, '.env.example'), envPath);
  let text = readFileSync(envPath, 'utf8');
  const has = (k: string) => new RegExp(`^${k}=.+$`, 'm').test(text);
  if (!has('MASTER_KEY')) text = setEnv(text, 'MASTER_KEY', genKey());
  if (!has('ADMIN_PASSWORD_HASH')) {
    const password = randomToken(24);
    text = setEnv(text, 'ADMIN_PASSWORD', password);
    text = setEnv(text, 'ADMIN_PASSWORD_HASH', await sha256(password));
  }
  writeFileSync(envPath, text, { mode: 0o600 });
  return text;
}

/** Runs a command, showing its output, and returns that output. `input` goes to its stdin. */
function run(args: string[], input?: string): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('npx', args, {
      cwd: root,
      stdio: [input === undefined ? 'inherit' : 'pipe', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
      process.stdout.write(d);
    });
    if (input !== undefined) child.stdin?.end(input);
    child.on('close', (code) => resolve({ ok: code === 0, out }));
  });
}

const say = (t: string) => process.stdout.write(`\n\x1b[1m${t}\x1b[0m\n`);

const [command, arg] = process.argv.slice(2);

switch (command) {
  case 'gen-key':
    process.stdout.write(`${genKey()}\n`);
    break;

  case 'hash-password': {
    if (!arg) throw new Error('Usage: npm run cli -- hash-password <password>');
    process.stdout.write(`${await sha256(arg)}\n`);
    break;
  }

  case 'keys': {
    await ensureKeys();
    process.stdout.write('Wrote MASTER_KEY, ADMIN_PASSWORD and ADMIN_PASSWORD_HASH to .env.\n');
    break;
  }

  case 'setup': {
    // Safe to run again: it keeps your keys, redeploys, and sends .env's current values to Cloudflare.
    say('1/4  Keys');
    let text = await ensureKeys();
    process.stdout.write('MASTER_KEY and your admin password are in .env. Back up .env somewhere safe.\n');

    say('2/4  Deploying to Cloudflare (Wrangler opens a browser to sign in the first time)');
    const deployed = await run(['wrangler', 'deploy']);
    if (!deployed.ok) {
      process.stdout.write('\nThe deploy failed. Fix the error above, then run `npm run setup` again.\n');
      process.exit(1);
    }
    const url = /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(deployed.out)?.[0];
    const current = readEnv(text).PUBLIC_URL;
    if (url && (!current || current.includes('<'))) {
      text = setEnv(text, 'PUBLIC_URL', url);
      writeFileSync(envPath, text, { mode: 0o600 });
    }
    const env = readEnv(text);
    if (!env.PUBLIC_URL || env.PUBLIC_URL.includes('<')) {
      process.stdout.write(
        '\nSet PUBLIC_URL in .env to your Worker address, then run `npm run setup` again.\n',
      );
      process.exit(1);
    }

    say('3/4  Sending settings to Cloudflare as secrets');
    const secrets = Object.fromEntries(WORKER_SECRETS.filter((k) => env[k]).map((k) => [k, env[k]]));
    if (!(await run(['wrangler', 'secret', 'bulk'], JSON.stringify(secrets))).ok) process.exit(1);

    say('4/4  Creating the database tables');
    if (!(await run(['wrangler', 'd1', 'migrations', 'apply', 'DB', '--remote'])).ok) process.exit(1);

    const apps = [env.GOOGLE_CLIENT_ID ? null : 'Google', env.SLACK_CLIENT_ID ? null : 'Slack'].filter(
      Boolean,
    );
    say('Done');
    process.stdout.write(
      [
        `Admin page:   ${env.PUBLIC_URL}/admin`,
        'Password:     the ADMIN_PASSWORD line in .env',
        `Claude URL:   ${env.PUBLIC_URL}/mcp   (claude.ai → Customize → Connectors → Add custom connector)`,
        '',
        apps.length
          ? `Next: ${apps.join(' and ')} need a one-time app setup. Open the admin page and click "Setup guide" on that app. When you have added the IDs to .env, run \`npm run setup\` again.`
          : 'Next: open the admin page and connect your accounts. Each app has a "Setup guide".',
        '',
      ].join('\n'),
    );
    break;
  }

  case 'export': {
    // Writes this computer's accounts as SQL. Apply it to Cloudflare with:
    //   npx wrangler d1 execute switchboard --remote --file <file>
    const { openSqlite } = await import('./runtime/node.ts');
    const { exportSql } = await import('./db.ts');
    const db = openSqlite(process.env.DATABASE_PATH ?? join(root, 'data', 'switchboard.sqlite'));
    const file = arg ?? 'switchboard-export.sql';
    writeFileSync(file, `${await exportSql(db)}\n`, { mode: 0o600 });
    process.stdout.write(
      `Wrote ${file}. Send it to Cloudflare with:\n  npx wrangler d1 execute switchboard --remote --file ${file}\n`,
    );
    break;
  }

  case 'import': {
    // Replaces this computer's accounts with an export from either side. From Cloudflare, make one with:
    //   npx wrangler d1 export switchboard --remote --no-schema --table accounts --table credentials --output <file>
    if (!arg) throw new Error('Usage: npm run cli -- import <file.sql>');
    const { DatabaseSync } = await import('node:sqlite');
    const { openSqlite } = await import('./runtime/node.ts');
    const path = process.env.DATABASE_PATH ?? join(root, 'data', 'switchboard.sqlite');
    openSqlite(path); // creates the tables if this is a new database
    const db = new DatabaseSync(path);
    db.exec('BEGIN; DELETE FROM credentials; DELETE FROM accounts;');
    db.exec(readFileSync(arg, 'utf8'));
    db.exec('COMMIT');
    process.stdout.write(
      `Imported ${String(db.prepare('SELECT count(*) AS n FROM accounts').get()?.n)} accounts.\n`,
    );
    break;
  }

  default:
    process.stdout.write(
      'Commands: setup, keys, gen-key, hash-password <password>, export [file], import <file>\n',
    );
}
