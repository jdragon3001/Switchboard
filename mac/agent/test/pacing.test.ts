import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockSignal, check, describeRetry, emptyState, freeze, loginSignal, record, unrecord, type State } from '../src/pacing.ts';

const noon = new Date(2026, 11, 10, 12, 0, 0);
const empty = (): State => emptyState();

test('allows the first DM during the day', () => {
  assert.deepEqual(check(empty(), 'dm', 'alice', noon), { ok: true });
});

test('a second DM to the same person is allowed once the gap has passed', () => {
  const s = empty();
  s.log.push({ kind: 'dm', target: 'alice', at: noon.getTime() - 3_600_000 });
  assert.deepEqual(check(s, 'dm', 'alice', noon), { ok: true });
});

test('never likes the same post twice', () => {
  const s = empty();
  s.log.push({ kind: 'like', target: 'p1', at: noon.getTime() - 86_400_000 * 3 });
  assert.equal(check(s, 'like', 'p1', noon).ok, false);
});

test('waits the gap between DMs and says when to retry', () => {
  const s = empty();
  s.log.push({ kind: 'dm', target: 'alice', at: noon.getTime() - 60_000 });
  const v = check(s, 'dm', 'bob', noon);
  assert.equal(v.ok, false);
  assert.equal(!v.ok && v.retryAt, noon.getTime() + 3 * 60_000);
});

test('stops at the daily cap', () => {
  const s = empty();
  s.log.push({ kind: 'dm', target: 'old', at: noon.getTime() - 86_400_000 * 30 });
  for (let i = 10; i > 0; i--) s.log.push({ kind: 'dm', target: `u${i}`, at: noon.getTime() - 3_600_000 * i });
  assert.equal(check(s, 'dm', 'new', noon).ok, false);
});

test('does not send at night', () => {
  const v = check(empty(), 'dm', 'alice', new Date(2026, 11, 10, 23, 0));
  assert.equal(v.ok, false);
  assert.equal(!v.ok && new Date(v.retryAt as number).getHours(), 9);
});

test('refuses everything while frozen, then recovers', () => {
  const s = empty();
  freeze(s, 'action blocked', noon);
  assert.equal(check(s, 'like', 'p1', noon).ok, false);
  assert.equal(check(s, 'like', 'p1', new Date(noon.getTime() + 49 * 3_600_000)).ok, true);
});

test('record and unrecord keep the log honest', () => {
  const s = empty();
  record(s, 'dm', 'alice', noon);
  assert.equal(s.log.length, 1);
  unrecord(s, 'dm', 'alice', noon.getTime());
  assert.equal(s.log.length, 0);
});

test('spots block pages and tells them apart from a lost session', () => {
  assert.ok(blockSignal('https://www.instagram.com/challenge/abc/', ''));
  assert.ok(blockSignal('https://www.instagram.com/direct/t/1/', 'Try Again Later. We limit how often you can do certain things'));
  assert.equal(blockSignal('https://www.instagram.com/direct/t/1/', 'hello there'), null);
  assert.equal(blockSignal('https://www.instagram.com/accounts/login/', ''), null);
  assert.ok(loginSignal('https://www.instagram.com/accounts/login/?next=/direct/'));
});

test('describes when a refused action can run', () => {
  const v = check(empty(), 'dm', 'a', new Date(2026, 11, 10, 23, 0));
  assert.match(describeRetry(v as { ok: false; reason: string }), /outside active hours.*can run again at/);
});
