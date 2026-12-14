import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { typeLikeAPerson } from '../src/human.ts';

test('types the exact text, and no two keys keep the same time', async () => {
  let typed = '';
  const holds: number[] = [];
  const at: number[] = [];
  const keyboard = {
    type: async (key: string, o: { delay: number }) => { typed += key; holds.push(o.delay); at.push(performance.now()); },
    press: async (key: string) => { assert.equal(key, 'Shift+Enter'); typed += '\n'; },
  };
  const text = 'Hi you 👋\n\nsee you soon';
  await typeLikeAPerson({ keyboard } as unknown as Page, text);
  assert.equal(typed, text);
  assert.equal(new Set(holds).size, holds.length);
  const gaps = at.slice(1).map((t, i) => t - at[i]!);
  assert.ok(Math.max(...gaps) - Math.min(...gaps) > 15);
});
