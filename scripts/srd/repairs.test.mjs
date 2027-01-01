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

test('moves the higher-slot text into its own field', () => {
  const description = 'It heals.  Using a Higher-Level Spell Slot. The healing increases.';
  const [fixed] = repairSpells([spell({ description })]);
  assert.equal(fixed.description, 'It heals.');
  assert.equal(fixed.higher_level, 'The healing increases.');
});

test('stops at upgrade text in both fields', () => {
  const both = { description: 'Using a Higher-Level Spell Slot. More.', higher_level: 'More.' };
  assert.throws(() => repairSpells([spell(both)]), /in the description and in higher_level/);
});

test('moves the cantrip upgrade the same way', () => {
  const description = 'It burns. Cantrip Upgrade. The damage increases.';
  const [fixed] = repairSpells([spell({ description })]);
  assert.equal(fixed.higher_level, 'The damage increases.');
});

test('takes Concentration out of the duration', () => {
  const [fixed] = repairSpells([spell({ duration: 'Concentration up to 10 minutes' })]);
  assert.equal(fixed.duration, 'up to 10 minutes');
  assert.equal(fixed.concentration, true);
});
