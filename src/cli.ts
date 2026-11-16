// The switchboard command line: npm run cli -- <command>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

  case 'setup': {
    // Creates MASTER_KEY and a random admin password once. Running it again keeps both.
    let text = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
    const has = (k: string) => new RegExp(`^${k}=.+$`, 'm').test(text);
    if (!has('MASTER_KEY')) text = setEnv(text, 'MASTER_KEY', genKey());
    if (!has('ADMIN_PASSWORD_HASH')) {
      const password = randomToken(24);
      text = setEnv(text, 'ADMIN_PASSWORD', password);
      text = setEnv(text, 'ADMIN_PASSWORD_HASH', await sha256(password));
    }
    writeFileSync(envPath, text, { mode: 0o600 });
    process.stdout.write('Wrote MASTER_KEY, ADMIN_PASSWORD and ADMIN_PASSWORD_HASH to .env.\n');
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
      'Commands: setup, gen-key, hash-password <password>, export [file], import <file>\n',
    );
}
