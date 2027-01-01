// node --test scripts/srd/repairs.test.mjs (part of npm run srd:check)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repairSpells, speciesTraits } from './repairs.mjs';

const spell = (fields) => ({
  index: 'a-spell',
  range: 'Touch',
  components: ['V'],
  duration: 'Instantaneous',
  concentration: false,
  description: 'Text.',
  ...fields,
});
const repair = (fields, fixes = []) => repairSpells([spell(fields)], fixes)[0];

test('takes the components out of the range', () => {
  const fixed = repair({ range: '30 feet Component: V, S', components: [] });
  assert.equal(fixed.range, '30 feet');
  assert.deepEqual(fixed.components, ['V', 'S']);
});

test('stops at a range it cannot split', () => {
  assert.throws(
    () => repair({ range: 'Touch Component: a pin', components: [] }),
    /cannot split the range/,
  );
});

test('moves the higher-slot text into its own field', () => {
  const description = 'It heals.  Using a Higher-Level Spell Slot. The healing increases.';
  const fixed = repair({ description });
  assert.equal(fixed.description, 'It heals.');
  assert.equal(fixed.higher_level, 'The healing increases.');
});

test('stops at upgrade text in both fields', () => {
  const both = { description: 'Using a Higher-Level Spell Slot. More.', higher_level: 'More.' };
  assert.throws(() => repair(both), /in the description and in higher_level/);
});

test('moves the cantrip upgrade the same way', () => {
  const description = 'It burns. Cantrip Upgrade. The damage increases.';
  const fixed = repair({ description });
  assert.equal(fixed.higher_level, 'The damage increases.');
});

test('takes Concentration out of the duration', () => {
  const fixed = repair({ duration: 'Concentration up to 10 minutes' });
  assert.equal(fixed.duration, 'up to 10 minutes');
  assert.equal(fixed.concentration, true);
});

const hand = { spell: 'a-spell', field: 'material', faulty: /a, pin/, text: 'a pin', reason: 'x' };

test('applies a hand fix to its spell', () => {
  assert.equal(repair({ material: 'a, pin' }, [hand]).material, 'a pin');
});

test('moves a stat block to the end of the description', () => {
  const block = { ...hand, field: 'higher_level', faulty: / AC 15$/, text: '', append: 'AC 15' };
  const fixed = repair({ higher_level: 'More. AC 15' }, [block]);
  assert.equal(fixed.higher_level, 'More.');
  assert.equal(fixed.description, 'Text.\nAC 15');
});

test('stops at a hand fix the source no longer needs', () => {
  assert.throws(() => repair({ material: 'a pin' }, [hand]), /no longer needs .* a-spell material/);
});

test('stops at a hand fix for a spell the source no longer has', () => {
  assert.throws(() => repairSpells([], [hand]), /no longer needs .* a-spell material/);
});

const trait = (index, name, species) => ({ index, name, species, description: 'Text.' });
const source = {
  species: [{ index: 'orc', traits: [{ index: 'sight' }] }],
  subspecies: [{ index: 'drow', traits: [{ index: 'sight' }, { index: 'fire' }] }],
  traits: [
    trait('sight', 'Darkvision', [{ index: 'orc' }]),
    trait('fire', 'Breath Weapon: Fire', [{ index: 'orc' }]),
  ],
};
const added = { species: 'orc', trait: 'Breath Weapon', like: 'fire', text: 'Text.', reason: 'x' };

test('keeps a trait the species shares with a subspecies, not one of the subspecies alone', () => {
  const rows = speciesTraits(source, []);
  assert.deepEqual(
    rows.map((r) => r.name),
    ['Darkvision'],
  );
});

test('adds the traits typed in by hand', () => {
  const rows = speciesTraits(source, [added]);
  assert.deepEqual(rows.at(-1), {
    species: 'orc',
    name: 'Breath Weapon',
    description: 'Text.',
    minLevel: 1,
    sortOrder: 2,
  });
});

test('stops at a hand-made trait the source now has', () => {
  const there = { ...added, trait: 'Darkvision' };
  assert.throws(() => speciesTraits(source, [there]), /no longer needs .* orc Darkvision/);
});

const traitHand = {
  traitIndex: 'sight',
  field: 'description',
  faulty: /Text/,
  text: 'Words',
  reason: 'x',
};

test('applies a hand fix to the text of a species trait', () => {
  assert.equal(speciesTraits(source, [traitHand])[0].description, 'Words.');
});

test('stops at a trait text fix the source no longer needs', () => {
  const done = { ...traitHand, faulty: /Missing/ };
  assert.throws(() => speciesTraits(source, [done]), /no longer needs .* sight description/);
  const gone = { ...traitHand, traitIndex: 'wings' };
  assert.throws(() => speciesTraits(source, [gone]), /no longer needs .* wings description/);
});

test('reads the level a trait comes at from its first words', () => {
  const late = { ...added, text: 'When you reach character level 5, you can fly.' };
  assert.equal(speciesTraits(source, [late]).at(-1).minLevel, 5);
});
