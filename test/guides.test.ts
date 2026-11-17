import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DOCS_PLACE, guideFor, guidesMarkdown, placeFor } from '../src/guides.ts';
import { inlineMd } from '../src/pages.ts';
import { PROVIDERS } from '../src/providers/index.ts';
import { csrfFrom, login, setup } from './helpers.ts';

test('every app has a guide', () => {
  for (const p of PROVIDERS) assert.ok(guideFor(p.id, DOCS_PLACE), `no guide for ${p.id}`);
});

test('docs/providers.md matches the guides (run npm run docs)', () => {
  const file = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../docs/providers.md'), 'utf8');
  assert.equal(file, guidesMarkdown());
});

test('the admin guide fills in this server address and its Google authorized domain', async () => {
  const { request } = await setup();
  const cookie = await login(request);
  const res = await request('/admin/guide/google', { headers: { cookie } });
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.ok(csrfFrom(body));
  assert.match(body, /https:\/\/sb\.example\.com\/callback\/google/);
  assert.match(body, /<code>example\.com<\/code>/);
  assert.deepEqual(placeFor('https://switchboard.you.workers.dev'), {
    host: 'switchboard.you.workers.dev',
    domain: 'you.workers.dev',
  });
});

test('guides need a session', async () => {
  const { request } = await setup();
  const res = await request('/admin/guide/notion');
  assert.equal(res.status, 303);
});

test('guide Markdown escapes HTML and allows only https links', async () => {
  const out = String(await inlineMd('<b>x</b> **bold** `c` [ok](https://a.b/c) [bad](javascript:alert(1))'));
  assert.ok(!out.includes('<b>'));
  assert.match(out, /<strong>bold<\/strong> <code>c<\/code> <a href="https:\/\/a\.b\/c"/);
  assert.ok(!out.includes('href="javascript'));
});
