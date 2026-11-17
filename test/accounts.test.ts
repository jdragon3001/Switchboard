import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as repo from '../src/db.ts';
import { callTool } from '../src/mcp.ts';
import { csrfFrom, form, json, login, setup } from './helpers.ts';

// Notion's "who am I" call: a good key returns its workspace, anything else is refused.
const notion = (req: Request) => {
  if (!req.url.includes('api.notion.com')) return;
  const key = req.headers.get('authorization')?.replace('Bearer ', '') ?? '';
  if (!key.startsWith('good')) return json({ object: 'error', status: 401, code: 'unauthorized' }, 401);
  if (req.url.includes('/v1/search')) return json({ results: [], has_more: false });
  return json({ id: `bot-${key}`, bot: { workspace_id: `ws-${key}`, workspace_name: `Workspace ${key}` } });
};

async function signedIn() {
  const ctx = await setup([notion]);
  const cookie = await login(ctx.request);
  const csrf = csrfFrom(await (await ctx.request('/admin', { headers: { cookie } })).text());
  const post = async (path: string, data: Record<string, string>) => {
    const res = await ctx.request(path, {
      ...form({ csrf, ...data }),
      headers: { ...form({}).headers, cookie },
    });
    return decodeURIComponent(res.headers.get('location') ?? '');
  };
  return { ...ctx, post };
}

test('account names can have capitals and spaces, and Claude finds them ignoring case', async () => {
  const { env, post } = await signedIn();
  assert.match(
    await post('/admin/apikey/notion', { label: '  Team   Notion ', key: 'good1' }),
    /Connected/,
  );
  const [a] = await repo.listAccounts(env.db, 'notion');
  assert.equal(a?.label, 'Team Notion');
  const r = await callTool(env, 'notion_search', { account: 'team notion', query: 'x' });
  assert.doesNotMatch(
    String(r.content[0] && 'text' in r.content[0] ? r.content[0].text : ''),
    /account_not_found/,
  );
});

test('names must be unique per app ignoring case, and "all" is reserved', async () => {
  const { env, post } = await signedIn();
  await post('/admin/apikey/notion', { label: 'Work', key: 'good1' });
  assert.match(await post('/admin/apikey/notion', { label: 'WORK', key: 'good2' }), /already used/);
  assert.match(await post('/admin/apikey/notion', { label: 'All', key: 'good3' }), /other than "all"/);
  assert.match(await post('/admin/apikey/notion', { label: 'x'.repeat(41), key: 'good4' }), /up to 40/);
  assert.equal((await repo.listAccounts(env.db, 'notion')).length, 1);
});

test('a key is checked by trying it, not by its format', async () => {
  const { env, post } = await signedIn();
  assert.match(
    await post('/admin/apikey/notion', { label: 'Bad', key: 'ntn_looks_right_but_wrong' }),
    /didn't accept that key/,
  );
  assert.equal((await repo.listAccounts(env.db, 'notion')).length, 0);
  assert.match(
    await post('/admin/apikey/notion', { label: 'Any format', key: 'good-without-prefix' }),
    /Connected/,
  );
});
