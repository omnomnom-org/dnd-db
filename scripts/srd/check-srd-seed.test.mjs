// node --test scripts/srd/check-srd-seed.test.mjs (part of npm run srd:check)
// Breaks a copy of the seed, one spell or trait for each rule, and expects the check to say so.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// The output of the check on a copy of the seed with `sql` run after it.
function checkAfter(sql) {
  const copy = mkdtempSync(join(tmpdir(), 'srd-check-'));
  try {
    for (const dir of ['scripts/srd', 'migrations', 'seed']) {
      cpSync(join(root, dir), join(copy, dir), { recursive: true });
    }
    writeFileSync(join(copy, 'seed/99-break.sql'), sql);
    const check = join(copy, 'scripts/srd/check-srd-seed.mjs');
    return spawnSync(process.execPath, ['--no-warnings', check], { encoding: 'utf8' });
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

const spell = (slug, set) => `UPDATE Spell SET ${set} WHERE spellSlug = '${slug}';`;
const replace = (slug, column, from, to) =>
  spell(slug, `${column} = replace(${column}, ${from}, ${to})`);
const trait = (name, from, to) =>
  `UPDATE SpeciesTrait SET speciesTraitDescription =
    replace(speciesTraitDescription, '${from}', '${to}') WHERE speciesTraitName = '${name}';`;

// [what is broken, the change, what the check has to say]
const BREAKS = [
  [
    'a lost concentration',
    spell('protection-from-evil-and-good', 'spellConcentration = 0'),
    'protection-from-evil-and-good lasts up to a time without concentration',
  ],
  [
    'a description cut before its tables',
    replace(
      'control-weather',
      'spellDescription',
      "' conditions to take effect. Once they do so, you can change the conditions again.'",
      "''",
    ),
    'control-weather differs from its hand fix',
  ],
  [
    'a sentence of another spell',
    replace(
      'control-water',
      'spellDescription',
      "char(10) || '  Redirect Flow.'",
      "' conditions to take effect. The weather returns.' || char(10) || '  Redirect Flow.'",
    ),
    'control-water differs from its hand fix',
  ],
  [
    'an exception that is no longer needed',
    spell('telekinesis', "spellDescription = spellDescription || ' stays.'"),
    'telekinesis ends in a full stop now',
  ],
  [
    'higher-slot text without its heading',
    spell(
      'aid',
      "spellDescription = spellDescription || ' More for each spell slot level above 2.', spellHigherLevel = NULL",
    ),
    'aid has higher-slot text in its description only',
  ],
  [
    'higher-slot text under another heading',
    spell(
      'bane',
      "spellDescription = spellDescription || ' At Higher Levels. More.', spellHigherLevel = NULL",
    ),
    'bane has higher-slot text in its description only',
  ],
  [
    'a wrong cost',
    spell('shapechange', 'spellMaterialCostGp = 15'),
    'shapechange has a cost that is not the first price in its material',
  ],
  [
    'a stray comma',
    replace('bless', 'spellMaterial', "'a Holy'", "'a sprinkling of, Holy'"),
    'bless has a stray comma in its material',
  ],
  [
    'a lost somatic component',
    spell('fireball', 'spellSomatic = 0'),
    'fireball has a somatic component against the SRD',
  ],
  [
    'a lost verbal component',
    spell('fire-bolt', 'spellVerbal = 0'),
    'fire-bolt has a verbal component against the SRD',
  ],
  ['a lost material', spell('sleep', 'spellMaterial = NULL'), '188 spells have a material'],
  [
    'a wrong number in a table cell',
    replace('teleport', 'spellDescription', "'44-53 | 54-00'", "'44-53 | 45-00'"),
    'teleport differs from its hand fix',
  ],
  [
    'a wrong range of Darkvision',
    trait('Darkvision (120 ft.)', '120', '60'),
    'Darkvision (120 ft.) does not say 120 feet',
  ],
  [
    'wrong Breath Weapon dice',
    trait('Breath Weapon', '1d10 damage', '1d8 damage'),
    'dragonborn Breath Weapon differs from its hand fix',
  ],
];

test('the check names every break', () => {
  const run = checkAfter(BREAKS.map(([, sql]) => sql).join('\n'));
  assert.equal(run.status, 1);
  for (const [what, , message] of BREAKS) {
    assert.ok(run.stderr.includes(`FAIL ${message}`), `not seen: ${what}\n${run.stderr}`);
  }
});

test('the check allows "which, when dry," in a material', () => {
  const sql = spell('fireball', "spellMaterial = 'bat guano, which, when dry, burns'");
  const run = checkAfter(sql);
  assert.equal(run.status, 0, run.stderr);
});
