import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { mergeMonsters } from '../scripts/srd/merge-monsters.mjs';

const extraMonsters = JSON.parse(
  readFileSync(new URL('../scripts/srd/extra-monsters.json', import.meta.url), 'utf8'),
);
const source = [{ index: 'giant-octopus' }, { index: 'owl' }];
const extras = extraMonsters.map(({ index }) => ({ index }));

test('puts the extra monsters after the source monsters', () => {
  assert.deepEqual(
    mergeMonsters(source, extras).map((m) => m.index),
    ['giant-octopus', 'owl', 'octopus'],
  );
});

test('stops when the source has one of the extras, so it can be removed', () => {
  assert.throws(() => mergeMonsters([...source, { index: 'octopus' }], extras), {
    message: 'The source now has octopus; remove it from extra-monsters.json',
  });
});
