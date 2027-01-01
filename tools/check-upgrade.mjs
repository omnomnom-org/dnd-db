// A database that holds the release before can take this one, and go back, without an item changing.
//
//   node tools/check-upgrade.mjs <folder of the new release> [--previous <folder of the last release>] [--touches-items]
//
// Takes a database with the last release and the invented items of test/items.sql, once with the item backfill run by
// hand and once without. It loads the last release again, applies the new migrations, loads the new release and then
// the last one once more. After each load the tables of the releases have to be as a load into an empty database leaves
// them, and every item row as it was, its links still pointing to the rows of the same name. Without a release before, the
// new one stands in for it.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compare, levelOf, load, migrated, readKeys, readRelease, snapshot } from './compare.mjs';
import { keyExpression } from './release.mjs';

const BACKFILL = 'seed/07-items-backfill.sql';

const newest = (db) => db.prepare('SELECT version FROM DataRelease ORDER BY releaseID DESC LIMIT 1').get()?.version;
const versionOf = (release) => /VALUES \('(v[\d.]+)', 'loaded'/.exec(release.sql)[1];

function emptyPath(release) {
  const db = migrated(release.migrations);
  load(db, release.sql);
  return db;
}

/** Throws with what is wrong; returns what was done, as lines. */
export function checkUpgrade({ next, previous, touchesItems = false, keys = readKeys() }) {
  const newer = readRelease(next);
  const older = previous ? readRelease(previous) : newer;
  const done = [
    previous
      ? `From ${versionOf(older)} to ${versionOf(newer)} and back.`
      : `No release yet: ${versionOf(newer)} is loaded over itself.`,
  ];
  const items = readFileSync(new URL('../test/items.sql', import.meta.url), 'utf8').split(/^-- @backfill.*$/m);
  if (items.length !== 2) throw new Error('test/items.sql has no line "-- @backfill"');

  const clean = { older: snapshot(emptyPath(older), keys, { old: true }), newer: snapshot(emptyPath(newer), keys) };
  // Going back is refused for a release that drops or changes a table or a column.
  const schema = compare(clean.older, clean.newer);
  const major = levelOf({ ...schema, tables: {}, otherChanged: [] }) === 'major';

  for (const backfilled of older.files.has(BACKFILL) ? [true, false] : [false]) {
    const db = migrated(older.migrations);
    const pass = backfilled ? 'with the backfill' : 'without the backfill';
    let step = 'the release before';
    const attempt = (name, work) => {
      step = name;
      try {
        work();
      } catch (err) {
        throw new Error(`${pass}, ${step}: ${err.message}`);
      }
    };
    attempt('its load', () => load(db, older.sql));
    attempt('the items', () => {
      db.exec(items[0]);
      if (backfilled) load(db, older.files.get(BACKFILL).toString('utf8'));
      db.exec(items[1]);
    });

    // The rows a release must never touch, by the columns they have now.
    const owners = [...keys.live, ...keys.unowned, 'Source'].map((table) => {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => `"${c.name}"`);
      const where = table === 'Source' ? " WHERE sourceAbbrev = 'HB'" : '';
      return [table, `SELECT ${columns.join(', ')} FROM "${table}"${where} ORDER BY ${columns.join(', ')}`, columns];
    });
    const rows = () => owners.map(([table, sql]) => [table, JSON.stringify(db.prepare(sql).all())]);
    const before = rows();
    // A link is a number, and the number can stay while the row it names becomes another: compare the rows' names too.
    const links = owners.flatMap(([table, , columns]) =>
      db
        .prepare(`PRAGMA foreign_key_list("${table}")`)
        .all()
        .filter((fk) => keys.release[fk.table])
        .map((fk) => {
          const to = fk.to ?? db.prepare(`PRAGMA table_info("${fk.table}")`).all().find((c) => c.pk).name;
          const key = keyExpression(db, keys, fk.table);
          const name = `SELECT ${key} FROM "${fk.table}" WHERE "${fk.table}"."${to}" = "${table}"."${fk.from}"`;
          return [table, fk.from, `SELECT (${name}) AS name FROM "${table}" ORDER BY ${columns.join(', ')}`];
        }),
    );
    const names = () => links.map(([, , sql]) => JSON.stringify(db.prepare(sql).all()));
    const namesBefore = names();

    const check = (expected, version) => {
      for (const [table, now] of rows()) {
        const then = before.find(([t]) => t === table)[1];
        if (now !== then && !touchesItems) throw new Error(`rows of ${table} changed`);
        if (now !== then) done.push(`${pass}: rows of ${table} changed, as touches-items allows`);
      }
      for (const [i, now] of names().entries()) {
        const [table, column] = links[i];
        const what = `what rows of ${table} point to by ${column} changed`;
        if (now !== namesBefore[i] && !touchesItems) throw new Error(what);
        if (now !== namesBefore[i]) done.push(`${pass}: ${what}, as touches-items allows`);
      }
      const lost = db.prepare('PRAGMA foreign_key_check').all();
      if (lost.length) throw new Error(`${lost.length} links point nowhere, ${JSON.stringify(lost.slice(0, 3))}`);
      const diff = compare(expected, snapshot(db, keys, { old: true }));
      for (const [table, t] of Object.entries(diff.tables)) {
        // A table the expected side does not have is a newer one, which an older release leaves alone.
        if (diff.tablesAdded.includes(table)) continue;
        // The one Source row that is not the SRD's is from the items.
        const added = table === 'Source' ? t.added.filter((r) => r.label !== 'HB (Homebrew)') : t.added;
        const wrong = [...added, ...t.removed, ...t.changed];
        if (wrong.length) {
          throw new Error(`${table} is not as a load into an empty database leaves it: ${wrong[0].label}`);
        }
      }
      if (newest(db) !== version) throw new Error(`DataRelease says ${newest(db)}, not ${version}`);
    };

    attempt('the release before, once more', () => {
      load(db, older.sql);
      check(clean.older, versionOf(older));
    });
    attempt('the new migrations', () => {
      const applied = new Set(older.migrations.map(([name]) => name));
      for (const [, sql] of newer.migrations.filter(([name]) => !applied.has(name))) load(db, sql);
    });
    attempt('the new release', () => {
      load(db, newer.sql);
      check(clean.newer, versionOf(newer));
    });
    if (major) {
      done.push(`${pass}: new release taken; no way back, as it drops or changes a table or column.`);
      continue;
    }
    attempt('back to the release before', () => {
      load(db, older.sql);
      check(clean.older, versionOf(older));
    });
    done.push(`${pass}: old, old, new and old each loaded; release tables as from empty, item rows unchanged, and what they point to.`);
  }
  return done;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { previous: { type: 'string' }, 'touches-items': { type: 'boolean' } },
  });
  try {
    if (positionals.length !== 1) throw new Error('name the folder of the new release');
    const done = checkUpgrade({
      next: positionals[0],
      previous: values.previous,
      touchesItems: values['touches-items'],
    });
    console.log(done.join('\n'));
  } catch (err) {
    console.error(`FAIL ${err.message}`);
    process.exit(1);
  }
}
