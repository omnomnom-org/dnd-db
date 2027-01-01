// Loads every migrations/*.sql and seed/*.sql file into an in-memory SQLite database
// (node:sqlite, the same engine family as D1), with a few made-up Item rows, and checks that:
//   * every statement runs, with foreign keys enforced,
//   * PRAGMA foreign_key_check finds nothing,
//   * running all seeds a second time changes no row (idempotent),
//   * the made-up items are all still there, and only the columns that 0003 added have changed,
//   * the class table columns that build-srd-seed.mjs corrects have the SRD's values,
//   * no row has a fault that repairs.mjs puts right: one rule for each kind.
// Prints the row count of each seeded table. Exits non-zero on any failure.
//
//   node scripts/srd/check-srd-seed.mjs
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const migrationDir = join(root, 'migrations');
const seedDir = join(root, 'seed');
const sqlFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
const seeds = sqlFiles(seedDir);

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys = ON');
for (const file of sqlFiles(migrationDir)) {
  db.exec(readFileSync(join(migrationDir, file), 'utf8'));
}
// Made-up rows, so that 07-items-backfill.sql has something to fill. itemID does not count
// up by itself (see 0001), so each row brings its own.
db.exec(`INSERT INTO Item (itemID, itemName, itemDescriptionSource) VALUES
  (1, 'Bag of Holding', 'SRD 5.2.1, CC-BY-4.0'), (2, 'Ammunition', NULL),
  (3, 'Staff of the Magi', NULL), (4, 'Made up for this check', 'nobody')`);
// The columns of Item that 07 may fill: those that 0003 added.
const BACKFILLED = new Set([
  'itemSlug',
  'rarityID',
  'categoryID',
  'sourceID',
  'sourcePage',
  'itemRequiresAttunement',
  'itemHeader',
  'itemBaseRequirement',
]);
const itemColumns = db
  .prepare('PRAGMA table_info(Item)')
  .all()
  .map((c) => c.name)
  .filter((name) => !BACKFILLED.has(name));
const ownItems = () =>
  JSON.stringify(db.prepare(`SELECT ${itemColumns.join(', ')} FROM Item ORDER BY itemID`).all());
const itemsBefore = ownItems();

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  .all()
  .map((r) => r.name);
// Each table's rows, in an order that does not depend on how they were written.
const contents = () =>
  Object.fromEntries(
    tables.map((t) => [
      t,
      db
        .prepare(`SELECT * FROM "${t}"`)
        .all()
        .map((row) => JSON.stringify(row))
        .sort(),
    ]),
  );

const failures = [];
const runSeeds = () => {
  for (const file of seeds) {
    try {
      db.exec(readFileSync(join(seedDir, file), 'utf8'));
    } catch (err) {
      failures.push(`${file}: ${err.message}`);
    }
  }
};

runSeeds();
const first = contents();
runSeeds();
const second = contents();

const fk = db.prepare('PRAGMA foreign_key_check').all();
if (fk.length) failures.push(`foreign_key_check: ${JSON.stringify(fk.slice(0, 5))}`);
for (const t of tables) {
  const before = new Set(first[t]);
  const changed = second[t].filter((row) => !before.has(row)).length;
  if (first[t].length !== second[t].length || changed) {
    failures.push(
      `${t}: ${first[t].length} rows, then ${second[t].length} on re-run, ${changed} of them not the same`,
    );
  }
}
if (ownItems() !== itemsBefore) {
  failures.push('Item: a seed removed or added an item, or changed a column that 0003 did not add');
}

// Levels 1 to 20 as printed in the SRD 5.2.1: Druid Features (p. 41), Wizard Features (p. 77).
const CLASS_COLUMNS = [
  ['druid', 'cantripsKnown', '2 2 2 3 3 3 3 3 3 4 4 4 4 4 4 4 4 4 4 4'],
  ['wizard', 'preparedSpells', '4 5 6 7 9 10 11 12 14 15 16 16 17 18 19 21 22 23 24 25'],
];
const classColumn = db.prepare(`SELECT columnValue FROM ClassLevelValue
  WHERE classID = (SELECT classID FROM Class WHERE classSlug = ?) AND columnKey = ?
  ORDER BY level`);
for (const [slug, key, expected] of CLASS_COLUMNS) {
  const actual = classColumn
    .all(slug, key)
    .map((r) => r.columnValue)
    .join(' ');
  if (actual !== expected) failures.push(`${slug} ${key}: ${actual}, the SRD has ${expected}`);
}

// The tables that were cut or typed in, by the first column of their rows.
// A stat block's ability rows, by their names. The scores are compared with HAND_FIXES.
const abilityRows = (scores) =>
  scores.split(' ').map((score, i) => `${['Str', 'Dex', 'Con', 'Int', 'Wis', 'Cha'][i]} ${score}`);
const TABLE_ROWS = {
  'animate-objects': abilityRows('16 10 10 3 3 1'),
  'find-steed': abilityRows('18 12 14 6 12 8'),
  'giant-insect': abilityRows('17 13 15 4 14 3'),
  'summon-dragon': abilityRows('19 14 17 10 14 14'),
  augury: ['Omen', 'Weal', 'Woe', 'Weal and woe', 'Indifference'],
  confusion: ['1d10', '1', '2-6', '7-8', '9-10'],
  'control-water': [],
  'control-weather': [
    'Precipitation Stage',
    '1',
    '2',
    '3',
    '4',
    '5',
    'Temperature Stage',
    '1',
    '2',
    '3',
    '4',
    '5',
    '6',
    'Wind Stage',
    '1',
    '2',
    '3',
    '4',
    '5',
  ],
  creation: [
    'Materials Material',
    'Vegetable matter',
    'Stone or crystal',
    'Precious metals',
    'Gems',
    'Adamantine or mithral',
  ],
  'divine-word': ['Hit Points', '0-20', '21-30', '31-40', '41-50'],
  'prismatic-spray': ['Prismatic Rays 1d8', '1', '2', '3', '4', '5', '6', '7', '8'],
  'prismatic-wall': ['Prismatic Layers Order', '1', '2', '3', '4', '5', '6', '7'],
  reincarnate: ['1d10', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  teleport: [
    'Familiarity',
    'Permanent circle',
    'Linked object',
    'Very familiar',
    'Seen casually',
    'Viewed once or described',
    'False destination',
  ],
  scrying: [
    'Your Knowledge of the Target Is ...',
    'Secondhand (heard of the target)',
    'Firsthand (met the target)',
    'Extensive (know the target well)',
    "You Have the Target's ...",
    'Picture or other likeness',
    'Garment or other possession',
    'Body part, lock of hair, or bit of nail',
  ],
};
const firstColumn = (text) =>
  text
    .split('\n')
    .filter((line) => line.includes(' | '))
    .map((line) => line.slice(0, line.indexOf(' | ')));
// '7-8' after '2-6' follows on; '9' after '7' does not.
const hasGap = (cells) =>
  cells.some((cell, i) => {
    const here = /^(\d+)(?:-\d+)?$/.exec(cell);
    const before = /^(?:\d+-)?(\d+)$/.exec(cells[i - 1] ?? '');
    return (
      Boolean(here && before) && Number(here[1]) > 1 && Number(here[1]) !== Number(before[1]) + 1
    );
  });
// Every row of a table has as many cells as the line of column titles above it.
const unevenRows = (text) => {
  const cells = text.split('\n').map((line) => line.split(' | ').length);
  return cells.some((n, i) => n > 1 && cells[i - 1] > 1 && n !== cells[i - 1]);
};
// Descriptions that end without a full stop and are not a table.
const OPEN_ENDS = new Set([
  'greater-restoration', // a bulleted list
  'guards-and-wards', // a bulleted list
  'telekinesis', // cut in the source, and the SRD text at hand is cut at the same place
]);
const breaksOff = (s) => {
  const last = s.spellDescription.trimEnd().split('\n').at(-1);
  return !last.endsWith('.') && !last.includes(' | ') && !OPEN_ENDS.has(s.spellSlug);
};

// '1,500+ GP', with or without 'worth' before it.
const firstPrice = (material) => {
  const price = /(\d[\d,]*)\+? GP/.exec(material);
  return price ? Number(price[1].replaceAll(',', '')) : null;
};

const SPELL_RULES = [
  ['has no component', (s) => !s.spellVerbal && !s.spellSomatic && s.spellMaterial === null],
  [
    'has another field in its range',
    (s) => /:|Component|Duration|Concentration|Casting/.test(s.spellRange),
  ],
  [
    'has another field in its duration',
    (s) => /Concentration|Component|Range|Casting/.test(s.spellDuration),
  ],
  [
    'has another field in its casting time',
    (s) => /Range:|Duration:|Components?:|Concentration/.test(s.spellCastingTime),
  ],
  [
    'has an unmatched parenthesis in its material',
    (s) => (s.spellMaterial ?? '').split('(').length !== (s.spellMaterial ?? '').split(')').length,
  ],
  [
    'has a stray comma in its material',
    (s) =>
      /,,|\+, GP|\b(?:a|an|as|the|which|worth), |black, pearl|stone, for each/.test(
        s.spellMaterial,
      ),
  ],
  [
    'has a cost that is not the first price in its material',
    (s) => s.spellMaterialCostGp !== firstPrice(s.spellMaterial ?? ''),
  ],
  [
    'has a table with rows missing or rows of another spell',
    (s) =>
      Object.hasOwn(TABLE_ROWS, s.spellSlug) &&
      firstColumn(s.spellDescription).join('\n') !== TABLE_ROWS[s.spellSlug].join('\n'),
  ],
  ['has a table row with a cell lost', (s) => unevenRows(s.spellDescription)],
  ['has a gap in a numbered table', (s) => hasGap(firstColumn(s.spellDescription))],
  ['has a description that breaks off', breaksOff],
  [
    'has a stat block with its higher-level text',
    (s) => /MOD SAVE|\bAC \d/.test(s.spellHigherLevel),
  ],
  ['has a word split in two', (s) => /[a-z]- [a-z]/.test(s.spellDescription)],
  [
    'has its upgrade text in the description',
    (s) => /(?:Using a Higher-Level Spell Slot|Cantrip Upgrade)\./.test(s.spellDescription),
  ],
];
for (const spell of db.prepare('SELECT * FROM Spell ORDER BY spellSlug').all()) {
  for (const [fault, broken] of SPELL_RULES) {
    if (broken(spell)) failures.push(`${spell.spellSlug} ${fault}`);
  }
}

// The traits of each species, without those of its options.
const SPECIES_TRAITS = {
  dragonborn: [
    'Breath Weapon',
    'Damage Resistance',
    'Darkvision (60 ft.)',
    'Draconic Ancestry',
    'Draconic Flight',
  ],
  dwarf: ['Darkvision (120 ft.)', 'Dwarven Resilience', 'Dwarven Toughness', 'Stonecunning'],
  elf: ['Darkvision (60 ft.)', 'Elven Lineage', 'Fey Ancestry', 'Keen Senses', 'Trance'],
  gnome: ['Darkvision (60 ft.)', 'Gnomish Cunning', 'Gnomish Lineage'],
  goliath: ['Giant Ancestry', 'Large Form', 'Powerful Build'],
  halfling: ['Brave', 'Halfling Nimbleness', 'Luck', 'Naturally Stealthy'],
  human: ['Resourceful', 'Skillful', 'Versatile'],
  orc: ['Adrenaline Rush', 'Darkvision (120 ft.)', 'Relentless Endurance'],
  tiefling: ['Darkvision (60 ft.)', 'Fiendish Legacy', 'Otherworldly Presence'],
};
const traitsOf = db.prepare(`SELECT t.speciesTraitName AS name FROM SpeciesTrait t
  JOIN Species s USING (speciesID) WHERE s.speciesSlug = ? ORDER BY name`);
for (const [species, expected] of Object.entries(SPECIES_TRAITS)) {
  const names = traitsOf.all(species).map((r) => r.name);
  if (names.join() !== expected.join()) {
    failures.push(`${species} has the traits ${names.join(', ')}`);
  }
}

const traitsWithLevel = db.prepare(
  'SELECT speciesTraitName AS name, speciesTraitMinLevel AS level, speciesTraitDescription AS text FROM SpeciesTrait',
);
for (const t of traitsWithLevel.all()) {
  const stated = /^(?:When you reach|Starting at) character level (\d+)/.exec(t.text);
  if (stated && t.level !== Number(stated[1])) {
    failures.push(`${t.name} comes at level ${stated[1]}, speciesTraitMinLevel is ${t.level}`);
  }
  if (/[a-z]- [a-z]|^- /m.test(t.text)) failures.push(`${t.name} has a split word or a stray dash`);
}

for (const t of tables.filter((t) => first[t].length)) {
  console.log(`${t.padEnd(24)} ${first[t].length}`);
}
if (failures.length) {
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`OK: ${seeds.length} seed files, no FK violations, idempotent`);
