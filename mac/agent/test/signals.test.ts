import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockSignal, loginSignal } from '../src/signals.ts';

test('spots block pages', () => {
  assert.ok(blockSignal('https://www.instagram.com/challenge/abc/', ''));
  assert.ok(blockSignal('https://www.instagram.com/direct/t/1/', 'Try Again Later. We limit how often you can do certain things'));
  assert.equal(blockSignal('https://www.instagram.com/direct/t/1/', 'hello there'), null);
});

test('a lost session is a login signal, not a block', () => {
  assert.equal(blockSignal('https://www.instagram.com/accounts/login/', ''), null);
  assert.ok(loginSignal('https://www.instagram.com/accounts/login/?next=/direct/'));
});
