// Makes the files of a numbered release of the data from migrations/ and seed/:
//
//   release.sql    the load: a refusal of a database that holds rows of another source, seeds 01 to 06, then the retire
//                  step (rows of the tables the seeds do not clear that this release no longer has), then the marker row.
//                  No item table is written: 07 is left out.
//   data.tar.gz    migrations/, seed/ (07 included) and schema.sql
//   schema.sql     the tables of the release, made from the migrations
//   changes.md     what is different from the release before, for a person to read
//   manifest.json  version, commit, last migration, sha256 of each file, rows per table
//
//   node tools/release.mjs [--previous <folder of the last release>] [--out dist/new] [--breaking] [--commit <sha>]
//
// Without --previous it makes v1.0.0. With it, it writes nothing when nothing changed. The same input gives the same bytes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compare, levelOf, load, migrated, nextVersion, openSide, readKeys, readRelease, render, snapshot, sqlNames, VERSION } from './compare.mjs';
import { pack } from './tar.mjs';

const ITEM_BACKFILL = '07-items-backfill.sql';
export const SRD = 'SRD 5.2.1'; // the rollout asks for rows of another source too
const SRD_ID = `(SELECT sourceID FROM Source WHERE sourceAbbrev = '${SRD}')`;
const MAX_STATEMENT = 100_000; // bytes, the longest statement D1 takes
export const ASSETS = ['release.sql', 'data.tar.gz', 'schema.sql', 'changes.md', 'manifest.json'];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const quote = (s) => `'${s.replaceAll("'", "''")}'`;

/** The statements of an SQL file, each with its semicolon; strings, quoted names and comments are stepped over. */
export function statements(sql) {
  const found = [];
  const skip = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|;/g;
  let start = 0;
  for (const match of sql.matchAll(skip)) {
    if (match[0] !== ';') continue;
    found.push(sql.slice(start, match.index + 1));
    start = match.index + 1;
  }
  found.push(sql.slice(start));
  const bare = (s) => s.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
  return found.map(bare).filter((s) => s.trim() && s.trim() !== ';');
}

/** A release changes rows and nothing else. D1 refuses BEGIN and COMMIT, which SQLite here would take. */
function checkStatements(name, sql) {
  for (const statement of statements(sql)) {
    const shown = JSON.stringify(statement.slice(0, 60));
    if (!/^(?:INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i.test(statement)) {
      throw new Error(`${name}: a release only changes rows, not ${shown}`);
    }
    const bytes = Buffer.byteLength(statement);
    if (bytes > MAX_STATEMENT) {
      throw new Error(`${name}: a statement of ${bytes} bytes, D1 takes ${MAX_STATEMENT}: ${shown}`);
    }
  }
}

const readSql = (root, dir) =>
  readdirSync(join(root, dir))
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => [`${dir}/${f}`, readFileSync(join(root, dir, f))]);

const foreignKeys = (db, table) => db.prepare(`PRAGMA foreign_key_list("${table}")`).all();
const columnsOf = (db, table) => db.prepare(`PRAGMA table_info("${table}")`).all();
const ofSrd = (db, table) =>
  columnsOf(db, table).some((c) => c.name === 'sourceID') ? `sourceID = ${SRD_ID}` : '';

// A DELETE that takes every row of the SRD from a table: without a condition, by its source, or by the source of the rows
// they hang on. One that only takes some rows does not count, so that the retire step still looks at its table.
const OF_SRD = String.raw`sourceID\s*=\s*\(SELECT sourceID FROM Source WHERE sourceAbbrev = '${SRD.replaceAll('.', '\\.')}'\)`;
const EMPTIES = new RegExp(
  String.raw`^DELETE\s+FROM\s+"?(\w+)"?(?:\s+WHERE\s+(?:${OF_SRD}|\w+\s+IN\s+\(SELECT\s+\w+\s+FROM\s+\w+\s+WHERE\s+${OF_SRD}\)))?\s*;$`,
  'i',
);

// The tables a load empties (of the SRD's rows) before it fills them: those the seeds empty, and those that go with
// them because every row hangs on one of theirs. Whatever a release no longer has in them is gone without the retire step.
function cleared(db, keys, sql) {
  const found = new Set(statements(sql).flatMap((s) => EMPTIES.exec(s)?.[1] ?? []));
  for (let more = true; more; ) {
    more = false;
    for (const table of Object.keys(keys.release)) {
      const hangs = foreignKeys(db, table).some(
        (fk) =>
          fk.on_delete === 'CASCADE' &&
          found.has(fk.table) &&
          columnsOf(db, table).find((c) => c.name === fk.from).notnull,
      );
      if (hangs && !found.has(table)) {
        found.add(table);
        more = true;
      }
    }
  }
  return found;
}

// The given tables, those that point to others before the ones they point to.
function childrenFirst(db, tables) {
  const left = new Set([...tables].sort());
  const order = [];
  while (left.size) {
    const next = [...left].find(
      (t) => ![...left].some((other) => other !== t && foreignKeys(db, other).some((fk) => fk.table === t)),
    );
    if (!next) throw new Error(`foreign keys go round in a circle: ${[...left].join(', ')}`);
    left.delete(next);
    order.push(next);
  }
  return order;
}

// The natural key of a row of `table` as one text, as SQL: parts that are links are looked up in the row they point to.
export function keyExpression(db, keys, table) {
  const part = (t, column) => {
    const fk = foreignKeys(db, t).find((f) => f.from === column);
    const own = `"${t}"."${column}"`;
    if (!fk) return own;
    const pk = columnsOf(db, fk.table).filter((c) => c.pk);
    const to = fk.to ?? pk[0].name;
    // A key that is itself the natural one (a level, a code) needs no look up, and a table nobody owns has none.
    if (!keys.release[fk.table] || keys.release[fk.table].includes(to)) return own;
    const parts = keys.release[fk.table].map((c) => part(fk.table, c)).join(" || '/' || ");
    return `(SELECT ${parts} FROM "${fk.table}" WHERE "${fk.table}"."${to}" = ${own})`;
  };
  return keys.release[table].map((c) => `COALESCE(CAST(${part(table, c)} AS TEXT), '')`).join(" || '|' || ");
}

/** The statements that remove what the release no longer has, made from a database that holds exactly the release. */
export function retireStep(db, keys, seedSql) {
  const full = cleared(db, keys, seedSql);
  const kept = childrenFirst(db, Object.keys(keys.release).filter((t) => !full.has(t)));
  return kept.map((table) => {
    const where = [ofSrd(db, table)].filter(Boolean);
    const key = keyExpression(db, keys, table);
    const rows = db
      .prepare(`SELECT ${key} AS k FROM "${table}"`)
      .all()
      .map((r) => r.k);
    if (new Set(rows).size !== rows.length) throw new Error(`${table}: two rows have the same key`);
    if (rows.length) where.push(`${key} NOT IN (${rows.sort().map(quote).join(', ')})`);
    return `DELETE FROM "${table}"${where.length ? ` WHERE ${where.join(' AND ')}` : ''};`;
  });
}

const count = (db, table) => {
  const where = ofSrd(db, table);
  return `(SELECT COUNT(*) FROM "${table}"${where ? ` WHERE ${where}` : ''})`;
};

/** release.sql without its last statement, the marker, and how many rows the marker has to find. */
export function loadSql(root, keys = readKeys()) {
  const migrations = readSql(root, 'migrations').map(([n, b]) => [n, b.toString('utf8')]);
  migrations.forEach(([name], i) => {
    const number = String(i + 1).padStart(4, '0');
    if (!new RegExp(`^migrations/${number}_\\w+\\.sql$`).test(name)) {
      throw new Error(`${name}: migration number ${number} was expected, one file for each number`);
    }
  });
  const seeds = readSql(root, 'seed')
    .filter(([name]) => name !== `seed/${ITEM_BACKFILL}`)
    .map(([n, b]) => [n, b.toString('utf8')]);
  for (const [name, sql] of seeds) checkStatements(name, sql);
  const seedSql = seeds.map(([, sql]) => (sql.endsWith('\n') ? sql : `${sql}\n`)).join('');

  const db = migrated(migrations);
  load(db, seedSql);
  const tables = Object.keys(keys.release);
  const rows = {};
  for (const table of tables) {
    const where = ofSrd(db, table);
    rows[table] = db.prepare(`SELECT ${count(db, table)} AS n`).get().n;
    const all = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;
    if (where && all !== rows[table]) {
      throw new Error(`${table}: ${all - rows[table]} rows of another source than ${SRD}`);
    }
  }
  for (const table of [...keys.live, ...keys.unowned, ...keys.marker]) {
    if (db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n) {
      throw new Error(`${table}: the seeds put rows into a table a release does not own`);
    }
  }
  const body = `${refusal(db, tables)}${seedSql}-- What this release no longer has.\n${retireStep(db, keys, seedSql).join('\n')}\n`;
  checkStatements('the retire step', body);
  const counted = tables.map((t) => count(db, t)).join(' + ');
  return { db, migrations, body, rows, counted };
}

// The head of release.sql. The retire step and the seeds know the source of a row only where its table has one: own rows
// that hang on an own row would go with it, and an own row with the key of an SRD one would be overwritten. So the load
// is refused while there is a row of another source, by a row of DataRelease that its CHECK never stores.
function refusal(db, tables) {
  const counted = tables
    .filter((t) => t !== 'Source' && columnsOf(db, t).some((c) => c.name === 'sourceID'))
    .map((t) => `(SELECT COUNT(*) FROM "${t}" WHERE sourceID IS NOT ${SRD_ID})`)
    .join('\n    + ');
  return `-- WARNING: a database that takes releases holds only what this repository puts in it. This file stops, and changes
-- nothing, when a table with a sourceID holds a row of another source than ${SRD}. It cannot see a row of your own in a
-- table without a sourceID whose parents are all the SRD's (a feature of your own on an SRD class, a rarity of your
-- own): such a row is removed or overwritten without a word. The same holds for a row of yours that names the SRD as
-- its source. Run the file so that the first error ends it and undoes it, as D1 does; a tool that goes on after an
-- error is not stopped.
INSERT INTO DataRelease (version, state, dataSha256, rowsExpected, rowsFound)
  SELECT 'none', 'refused', '', 0, 0 WHERE 0 < ${counted};
`;
}

const marker = (version, dataSha256, expected, counted) =>
  'INSERT INTO DataRelease (version, state, dataSha256, rowsExpected, rowsFound)\n' +
  `  VALUES (${quote(version)}, 'loaded', '${dataSha256}', ${expected}, ${counted});\n`;

const withoutMarker = (sql) => sql.slice(0, sql.lastIndexOf('INSERT INTO DataRelease'));

function schemaSql(db) {
  const objects = db
    .prepare(
      `SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite~_%' ESCAPE '~'
       ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'view' THEN 3 ELSE 4 END, name`,
    )
    .all();
  return `-- The tables of this release, made from migrations/.\n${objects.map((o) => `${o.sql};\n`).join('')}`;
}

function changesMd(version, previous, body) {
  return [
    `# Data release ${version}`,
    '',
    previous ? `What is different from ${previous}.` : 'The first release.',
    'A release is a set of files. It is not a rollout: no database changes because it exists. No item is part of it.',
    '',
    body,
    '',
  ].join('\n');
}

const rowTable = (rows) =>
  [
    `${Object.values(rows).reduce((a, b) => a + b, 0)} rows.`,
    '',
    '| Table | rows |',
    '| --- | --- |',
    ...Object.entries(rows).map(([t, n]) => `| ${t} | ${n} |`),
  ].join('\n');

/** Writes the release into `out`, and returns { version }; { version: null } and no files when nothing changed. */
export function makeRelease({ root, out, previous, breaking = false, touchesItems = false, commit }) {
  const keys = readKeys(join(root, 'tools/keys.json'));
  const { db, migrations, body, rows, counted } = loadSql(root, keys);
  const schema = schemaSql(db);
  const sources = new Map(
    [...readSql(root, 'migrations'), ...readSql(root, 'seed')].concat([['schema.sql', Buffer.from(schema)]]),
  );
  const data = pack(sources);
  mkdirSync(out, { recursive: true });
  for (const name of ASSETS) rmSync(join(out, name), { force: true });

  let version = 'v1.0.0';
  let before = null;
  if (previous) {
    const manifest = JSON.parse(readFileSync(join(previous, 'manifest.json'), 'utf8'));
    before = manifest.version;
    if (!VERSION.test(before)) throw new Error(`${previous}: no version in manifest.json`);
    const last = readRelease(previous);
    // A database that has run a migration never runs it again, so none may change or go.
    for (const [name, sql] of last.migrations) {
      if (new Map(migrations).get(name) !== sql) {
        throw new Error(`${name} is part of ${before} and was changed, renamed or removed`);
      }
    }
    const now = sqlNames(sources, 'migrations').concat(sqlNames(sources, 'seed'), 'schema.sql');
    const same =
      withoutMarker(last.sql) === body &&
      now.length === last.files.size &&
      now.every((n) => last.files.get(n)?.equals(sources.get(n)));
    if (same) return { version: null, previous: before };
  }

  const expected = Object.values(rows).reduce((a, b) => a + b, 0);
  let text;
  if (previous) {
    const old = snapshot(openSide(previous), keys, { old: true });
    const next = snapshot(db, keys);
    const diff = compare(old, next);
    version = nextVersion(before, levelOf(diff, { breaking }) ?? 'patch');
    text = levelOf(diff) ? render(diff, next, old) : 'No row and no column is different; only the files are.';
    if (breaking) text = `**Marked as breaking: the meaning of data changed.**\n\n${text}`;
  } else {
    text = rowTable(rows);
  }

  const files = {
    'release.sql': body + marker(version, sha256(data), expected, counted),
    'data.tar.gz': data,
    'schema.sql': schema,
    'changes.md': changesMd(version, before, text),
  };
  // The file as it will be loaded, checked as a whole: into an empty database, with the marker's own count.
  const check = migrated(migrations);
  load(check, files['release.sql']);
  if (check.prepare('PRAGMA foreign_key_check').all().length) throw new Error('release.sql leaves broken links');

  for (const [name, content] of Object.entries(files)) writeFileSync(join(out, name), content);
  const manifest = {
    version,
    previous: before,
    commit,
    lastMigration: migrations.at(-1)[0],
    touchesItems,
    files: Object.fromEntries(Object.entries(files).map(([n, c]) => [n, sha256(c)])),
    rows,
  };
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { version, previous: before };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      previous: { type: 'string' },
      out: { type: 'string', default: 'dist/new' },
      breaking: { type: 'boolean' },
      'touches-items': { type: 'boolean' },
      commit: { type: 'string' },
    },
  });
  const root = fileURLToPath(new URL('..', import.meta.url));
  try {
    const commit =
      values.commit ?? execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const { version, previous } = makeRelease({ ...values, touchesItems: values['touches-items'], root, commit });
    console.log(version ? `${version} is in ${values.out}` : `Nothing changed since ${previous}: no release.`);
  } catch (err) {
    console.error(`FAIL ${err.message}`);
    process.exit(1);
  }
}
