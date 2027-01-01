// Loads every migrations/*.sql and seed/*.sql file into an in-memory SQLite database
// (node:sqlite, the same engine family as D1), with a few made-up Item rows, and checks that:
//   * every statement runs, with foreign keys enforced,
//   * PRAGMA foreign_key_check finds nothing,
//   * running all seeds a second time changes no table's row count (idempotent),
//   * the class table columns that build-srd-seed.mjs corrects have the SRD's values.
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
  (3, 'Staff of the Magi', NULL)`);

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  .all()
  .map((r) => r.name);
const counts = () =>
  Object.fromEntries(
    tables.map((t) => [t, db.prepare(`SELECT count(*) AS n FROM "${t}"`).get().n]),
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
const first = counts();
runSeeds();
const second = counts();

const fk = db.prepare('PRAGMA foreign_key_check').all();
if (fk.length) failures.push(`foreign_key_check: ${JSON.stringify(fk.slice(0, 5))}`);
for (const t of tables) {
  if (first[t] !== second[t]) failures.push(`${t}: ${first[t]} rows, then ${second[t]} on re-run`);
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

for (const t of tables.filter((t) => first[t])) console.log(`${t.padEnd(24)} ${first[t]}`);
if (failures.length) {
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`OK: ${seeds.length} seed files, no FK violations, idempotent`);
