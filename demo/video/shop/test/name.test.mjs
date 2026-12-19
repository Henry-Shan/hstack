import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cleanName } from '../src/name.mjs';

test('a name loses the spaces around it', () => {
  assert.equal(cleanName('  Mug '), 'Mug');
});

test('a name keeps the spaces inside it', () => {
  assert.equal(cleanName('Blue mug'), 'Blue mug');
});
