// node --test scripts/srd/repairs.test.mjs (part of npm run srd:check)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repairSpells } from './repairs.mjs';

const spell = (fields) => ({
  index: 'a-spell',
  range: 'Touch',
  components: ['V'],
  duration: 'Instantaneous',
  concentration: false,
  description: 'Text.',
  ...fields,
});

test('takes the components out of the range', () => {
  const [fixed] = repairSpells([spell({ range: '30 feet Component: V, S', components: [] })]);
  assert.equal(fixed.range, '30 feet');
  assert.deepEqual(fixed.components, ['V', 'S']);
});

test('stops at a range it cannot split', () => {
  assert.throws(
    () => repairSpells([spell({ range: 'Touch Component: a pin', components: [] })]),
    /cannot split the range/,
  );
});
