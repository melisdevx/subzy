import test from 'node:test';
import assert from 'node:assert/strict';
import { isUuid, normalizeAccount, parseCardKeys } from './validation';

const key = '550e8400-e29b-41d4-a716-446655440000';
test('UUID requires real version and variant bits', () => {
  assert.equal(isUuid(key), true);
  assert.equal(isUuid('550e8400-e29b-01d4-0716-446655440000'), false);
  assert.equal(isUuid('not-a-key'), false);
});
test('batch normalizes and deduplicates before enforcing the limit', () => {
  assert.deepEqual(parseCardKeys(`${key}\n${key.toUpperCase()}`), [key.toUpperCase()]);
  assert.throws(() => parseCardKeys(''));
  assert.throws(() => parseCardKeys(`${key}\ninvalid`));
  const keys = Array.from({ length: 101 }, (_, i) => `550e8400-e29b-41d4-a716-${String(i).padStart(12, '0')}`);
  assert.throws(() => parseCardKeys(keys.join('\n')));
});
test('account query allows documented UUID, email and E.164 forms only', () => {
  assert.equal(normalizeAccount(key.toUpperCase()), key);
  assert.equal(normalizeAccount(' user@example.com '), 'user@example.com');
  assert.equal(normalizeAccount('+77001234567'), '+77001234567');
  assert.throws(() => normalizeAccount('unknown'));
  assert.throws(() => normalizeAccount('a'.repeat(129)));
});
