import assert from 'node:assert/strict';
import { test } from 'node:test';
import { b64url, decrypt, deriveKeys, encrypt, fromB64, toB64 } from '../src/crypto.ts';
import { form, PASSWORD, setup } from './helpers.ts';

const key = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

test('base64 is right at every size, on every Node version', () => {
  for (const size of [0, 1, 2, 3, 0x8000, 0x8001, 100_000]) {
    const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 7) % 256);
    assert.equal(toB64(bytes), Buffer.from(bytes).toString('base64'));
    assert.deepEqual(fromB64(toB64(bytes)), bytes);
    assert.deepEqual(fromB64(b64url(bytes)), bytes);
  }
});

test('encryption round-trips', async () => {
  const keys = await deriveKeys(key());
  const { ciphertext, iv } = await encrypt(keys, '{"access_token":"ya29.secret"}', 'acct-1');
  assert.ok(!ciphertext.includes('ya29'));
  assert.equal(await decrypt(keys, ciphertext, iv, 'acct-1'), '{"access_token":"ya29.secret"}');
});

test('a tampered ciphertext is rejected', async () => {
  const keys = await deriveKeys(key());
  const { ciphertext, iv } = await encrypt(keys, 'hello', 'acct-1');
  const flipped = (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1);
  await assert.rejects(decrypt(keys, flipped, iv, 'acct-1'));
});

test("one account's ciphertext can't be read as another account's", async () => {
  const keys = await deriveKeys(key());
  const { ciphertext, iv } = await encrypt(keys, 'hello', 'acct-1');
  await assert.rejects(decrypt(keys, ciphertext, iv, 'acct-2'));
});

test('a different master key cannot decrypt', async () => {
  const { ciphertext, iv } = await encrypt(await deriveKeys(key()), 'hello', 'acct-1');
  await assert.rejects(decrypt(await deriveKeys(key()), ciphertext, iv, 'acct-1'));
});

test('a master key of the wrong length is refused', async () => {
  await assert.rejects(deriveKeys(b64url(new Uint8Array(16))), /32 bytes/);
});

test('admin login accepts the right password and refuses a wrong one', async () => {
  const { request } = await setup();
  const bad = await request('/admin/login', form({ password: 'nope', return_to: '/admin' }));
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('set-cookie'), null);
  const good = await request('/admin/login', form({ password: PASSWORD, return_to: '/admin' }));
  assert.equal(good.status, 303);
  assert.match(good.headers.get('set-cookie') ?? '', /sb_session=.+HttpOnly.+Secure.+SameSite=Lax/i);
});

test('login never redirects off-site', async () => {
  const { request } = await setup();
  const res = await request('/admin/login', form({ password: PASSWORD, return_to: '//evil.example' }));
  assert.equal(res.headers.get('location'), '/admin');
});

test('admin pages require a session, and forms require the CSRF token', async () => {
  const { request } = await setup();
  const anon = await request('/admin');
  assert.equal(anon.status, 303);
  assert.match(anon.headers.get('location') ?? '', /^\/admin\/login/);

  const cookie = (await request('/admin/login', form({ password: PASSWORD, return_to: '/admin' }))).headers
    .get('set-cookie')
    ?.split(';')[0] as string;
  const noCsrf = await request('/admin/revoke-sessions', {
    ...form({}),
    headers: { ...form({}).headers, Cookie: cookie },
  });
  assert.equal(noCsrf.status, 403);
});

test('a forged session cookie is refused', async () => {
  const { request } = await setup();
  const res = await request('/admin', { headers: { Cookie: `sb_session=${Date.now() + 1e9}.forged` } });
  assert.equal(res.status, 303);
});
