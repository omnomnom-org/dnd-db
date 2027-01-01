// Makes an empty database from migrations/ and seed/, as a new D1 database would get them, and
// fails on a statement that does not run, a foreign key that points nowhere, a database that is
// not whole, or a table whose number of rows is not the one in rows.json (beside this script).
//
//   node tools/check-database.mjs             checks, in memory
//   node tools/check-database.mjs dnd.sqlite  also writes the database to that file, which
//                                             must not exist yet
//   --release dist/new/release.sql            loads that file, as one load, in place of seed/
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { load } from './compare.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const expected = JSON.parse(readFileSync(new URL('rows.json', import.meta.url), 'utf8'));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { release: { type: 'string' } },
});
const [target] = positionals;
// A release writes its marker row.
if (values.release) expected.DataRelease = 1;

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys = ON');
const fail = (...messages) => {
  for (const message of messages) console.error(`FAIL ${message}`);
  process.exit(1);
};

const loaded = {};
for (const dir of values.release ? ['migrations'] : ['migrations', 'seed']) {
  const files = readdirSync(join(root, dir))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    try {
      db.exec(readFileSync(join(root, dir, file), 'utf8'));
    } catch (err) {
      fail(`${dir}/${file}: ${err.message}`);
    }
  }
  loaded[dir] = files.length;
}
if (values.release) {
  try {
    load(db, readFileSync(values.release, 'utf8'));
  } catch (err) {
    fail(`${values.release}: ${err.message}`);
  }
}

const failures = [];
const lost = db.prepare('PRAGMA foreign_key_check').all();
if (lost.length) {
  failures.push(`foreign_key_check: ${lost.length} rows, ${JSON.stringify(lost.slice(0, 5))}`);
}
// A file may have switched the checks off; integrity_check would then pass over them.
db.exec('PRAGMA ignore_check_constraints = OFF');
const integrity = db.prepare('PRAGMA integrity_check').all();
const problems = integrity.map((r) => r.integrity_check).filter((line) => line !== 'ok');
if (problems.length) failures.push(`integrity_check: ${problems.slice(0, 5).join('; ')}`);

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  .all()
  .map((r) => r.name);
const rows = new Map(
  tables.map((t) => [t, db.prepare(`SELECT count(*) AS n FROM "${t}"`).get().n]),
);
for (const table of new Set([...tables, ...Object.keys(expected)])) {
  if (rows.get(table) !== expected[table]) {
    const found = rows.has(table) ? `${rows.get(table)} rows` : 'no such table';
    failures.push(`${table}: ${found}, rows.json says ${expected[table] ?? 'nothing'}`);
  }
}
if (failures.length) fail(...failures);

if (target) {
  try {
    db.prepare('VACUUM INTO ?').run(target);
  } catch (err) {
    fail(`${target}: ${err.message}`);
  }
}
const total = [...rows.values()].reduce((sum, n) => sum + n, 0);
console.log(
  `OK: ${loaded.migrations} migrations, ${values.release ?? `${loaded.seed} seed files`}, ` +
    `${tables.length} tables, ${total} rows (SQLite ${db.prepare('SELECT sqlite_version() AS v').get().v})`,
);
