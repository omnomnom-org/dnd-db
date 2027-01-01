// The rollout of a release into a live database. .github/workflows/rollout.yml runs it; docs/rollout.md is for the owner.
//
//   node tools/rollout.mjs plan|apply|verify <version> --target production|staging (--remote | --local <folder>)
//
//   plan    reads the database and the releases, says what a load would change, and stops when it may not be done
//   apply   plans again, stops if that differs from the approved plan, runs the migrations, loads, and compares
//   verify  compares the database with the release
//
//   --accept-drift true, --accept-removed <n>, --items-exported true   what the owner allows
//   --approved <digest>    the digest that plan printed; apply stops when its own plan gives another one
//   --releases <folder>    releases out of folders instead of GitHub, with --local only
//   --names                names your own rows that stand in the way, on your own computer only
//
// The logs of this repository are public, and the database holds rows that are not. So nothing that wrangler or SQLite
// says is printed, only what kind of error it is. Of the database, counts are printed, and strings of rows that a release
// has, taken from the release. Of the item tables only numbers are ever asked for.
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compare, load, migrated, readKeys, readRelease, render, snapshot, VERSION } from './compare.mjs';
import { api, checkFiles, gh, isAncestor, releases as releaseList } from './github.mjs';
import { ASSETS, keyExpression, SRD, statements } from './release.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const TARGETS = { production: 'PRODUCTION', staging: 'STAGING' }; // the bindings of wrangler.jsonc
const WAIT = 5 * 60 * 1000; // between the two reads of a database with an unfinished load
const TABLES = 12; // tables read by one command
const LIST = 400_000; // characters of the list of changes; a step summary takes 1 MiB

/** Why the rollout does not go on. Its message is printed: it never holds anything out of the database. */
export class Stop extends Error {}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const quote = (v) => (typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
const many = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
const major = (version) => Number(VERSION.exec(version)[1]);
const byVersion = (a, b) => a.localeCompare(b, 'en', { numeric: true });

// ---------------------------------------------------------------------------
// wrangler

// An error of wrangler or SQLite can quote a row. Only which of these it is, is ever said.
const KINDS = [
  [/rows_of_another_source/, 'the database holds rows of another source'],
  [/FOREIGN KEY constraint failed/, 'a row would point to a row that is not there (FOREIGN KEY)'],
  [/UNIQUE constraint failed/, 'two rows would have the same key (UNIQUE)'],
  [/NOT NULL constraint failed/, 'a value is missing (NOT NULL)'],
  [/CHECK constraint failed/, 'a rule of a table is broken (CHECK)'],
  [/Authentication error|code: 10000|Unauthorized|not authorized/i, 'Cloudflare refuses the token'],
  [/fetch failed|ETIMEDOUT|ECONNRESET|ENOTFOUND|timed out/i, 'no connection to Cloudflare'],
];
export function kindOf(text) {
  const known = KINDS.find(([pattern]) => pattern.test(text));
  if (known) return known[1];
  const code = /SQLITE_(?:ERROR|CONSTRAINT|BUSY|TOOBIG|FULL|MISMATCH|AUTH|NOMEM|CORRUPT)/.exec(text);
  return code ? code[0] : 'an error whose text is not shown, because it can quote a row';
}

const QUIET = {
  CLOUDFLARE_CF_FETCH_ENABLED: 'false',
  WRANGLER_HIDE_BANNER: 'true',
  WRANGLER_SEND_ERROR_REPORTS: 'false',
  WRANGLER_SEND_METRICS: 'false',
  WRANGLER_WRITE_LOGS: 'false',
};

/** The one place that calls wrangler: the installed one, its arguments as a list, never through a shell. */
export const wrangler = (secrets = {}) => (args) => {
  const env = { ...process.env, ...secrets, ...QUIET };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return spawnSync('npx', ['--no-install', 'wrangler', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
};

/** What wrangler.jsonc says about the database of a target. */
export function databaseEntry(target, file = join(root, 'wrangler.jsonc')) {
  const config = JSON.parse(readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  const entry = config.d1_databases.find((d) => d.binding === TARGETS[target]);
  if (!Object.hasOwn(TARGETS, target ?? '') || !entry) throw new Stop('--target is production or staging');
  return entry;
}

/** A D1 database through wrangler: remote, or a local one kept in the folder `local`. */
export function openDatabase({ run, target, local, tmp }) {
  const { binding, database_name: name, database_id: id } = databaseEntry(target);
  const dir = mkdtempSync(join(tmp, 'wrangler-'));
  const config = join(dir, 'wrangler.json');
  const entry = { binding, database_name: name, ...(id && { database_id: id }), migrations_dir: 'migrations' };
  writeFileSync(config, JSON.stringify({ d1_databases: [entry] }));
  const where = local ? ['--local', '--persist-to', local] : ['--remote'];
  const call = (what, args) => {
    const done = run([...args, '--config', config]);
    if (done.status !== 0) throw new Stop(`${what} failed: ${kindOf(`${done.stdout}\n${done.stderr}`)}.`);
    return done.stdout;
  };
  const answer = (what, text) => {
    try {
      return JSON.parse(text);
    } catch {
      throw new Stop(`${what}: the answer of wrangler is not what it should be.`);
    }
  };
  return {
    remote: !local,
    /** The rows of each statement of `sql`. */
    query(sql, what = 'Reading the database') {
      const results = answer(what, call(what, ['d1', 'execute', name, ...where, '--json', '--command', sql]));
      const asked = statements(`${sql};`).length;
      if (!Array.isArray(results) || results.length !== asked || !results.every((r) => r.success && r.results)) {
        throw new Stop(`${what}: the answer of wrangler is not what it should be.`);
      }
      return results.map((r) => r.results);
    },
    loadFile(file) {
      call('The load', ['d1', 'execute', name, ...where, '--file', file, '--yes']);
    },
    migrate(migrations) {
      mkdirSync(join(dir, 'migrations'), { recursive: true });
      for (const [file, sql] of migrations) writeFileSync(join(dir, 'migrations', basename(file)), sql);
      call('A migration', ['d1', 'migrations', 'apply', name, ...where]);
    },
    /** Where Time Travel can go back to; remote only. */
    bookmark() {
      const what = 'Asking for the Time Travel bookmark';
      const { bookmark } = answer(what, call(what, ['d1', 'time-travel', 'info', name, '--json']));
      if (!/^[0-9a-f-]+$/.test(bookmark)) throw new Stop(`${what}: no bookmark in the answer.`);
      return bookmark;
    },
  };
}

// ---------------------------------------------------------------------------
// Releases

/** Releases out of folders <dir>/vX.Y.Z, for a local database. */
export const folderReleases = (dir) => ({
  versions: () => readdirSync(dir).filter((v) => VERSION.test(v)),
  fetch: (version) => (existsSync(join(dir, version, 'manifest.json')) ? { dir: join(dir, version) } : null),
});

// What gh says is about this repository, which anyone can read.
const ask = (call, more = '') => {
  try {
    return call();
  } catch (err) {
    throw new Stop(`GitHub did not answer as it should: ${err.message.trim()}${more}`);
  }
};

/** The releases of the repository on GitHub. Only one that cannot be changed and was made from `main` is taken. */
export function githubReleases(tmp, { repo = root, main = 'origin/main' } = {}) {
  const versions = () =>
    ask(releaseList)
      .filter((r) => !r.isDraft && !r.isPrerelease && VERSION.test(r.tagName))
      .map((r) => r.tagName);
  return {
    versions,
    fetch(version) {
      if (!versions().includes(version)) return null;
      if (ask(() => api(`releases/tags/${version}`)).immutable !== true) {
        throw new Stop(
          `the release ${version} is not immutable: its files could be changed after the approval. ` +
            'Turn on immutable releases in the settings of the repository, and make a new release.',
        );
      }
      const tag = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', `refs/tags/${version}^{commit}`], {
        encoding: 'utf8',
      });
      if (tag.status !== 0) throw new Stop(`the tag of ${version} is not in this checkout`);
      const commit = tag.stdout.trim();
      if (!isAncestor(commit, main, repo)) {
        throw new Stop(`the tag of ${version} is not reachable from main`);
      }
      const dir = join(tmp, 'releases', version);
      rmSync(dir, { recursive: true, force: true });
      ask(() => gh(['release', 'download', version, '--dir', dir]));
      return { dir, commit };
    },
  };
}

/** A release, its files checked against its manifest. */
export function readVersion(source, version) {
  const found = source.fetch(version);
  if (!found) throw new Stop(`there is no release ${version}`);
  const { dir, commit } = found;
  for (const name of ASSETS) {
    const file = join(dir, name);
    if (!existsSync(file) || !statSync(file).size) throw new Stop(`release ${version}: ${name} is missing or empty`);
  }
  let manifest;
  try {
    manifest = checkFiles(dir, version);
  } catch (err) {
    throw new Stop(err.message);
  }
  for (const name of ASSETS.filter((n) => n !== 'manifest.json')) {
    if (!manifest.files[name]) throw new Stop(`release ${version}: the manifest names no sha256 for ${name}`);
  }
  if (commit && manifest.commit !== commit) {
    throw new Stop(`release ${version}: the manifest names another commit than the tag`);
  }
  const { migrations, sql } = readRelease(dir);
  const marker = new RegExp(`^INSERT INTO DataRelease [^;]*VALUES \\('${version.replaceAll('.', '\\.')}', 'loaded',`);
  if (!marker.test(statements(sql).at(-1) ?? '')) {
    throw new Stop(`release ${version}: release.sql does not end with its marker`);
  }
  return { version, dir, manifest, migrations, sql };
}

/** tools/guard.py on release.sql as it was downloaded, and on the migrations the database has not run yet. */
export function guard(release, applied, touchesItems, tmp) {
  const dir = mkdtempSync(join(tmp, 'guard-'));
  mkdirSync(join(dir, 'tools'));
  mkdirSync(join(dir, 'migrations'));
  mkdirSync(join(dir, 'previous'));
  writeFileSync(join(dir, 'tools/keys.json'), readFileSync(join(root, 'tools/keys.json')));
  for (const [name, sql] of release.migrations) writeFileSync(join(dir, name), sql);
  const lastMigration = `migrations/${applied.at(-1) ?? '0000_none.sql'}`;
  writeFileSync(join(dir, 'previous/manifest.json'), JSON.stringify({ lastMigration }));
  const done = spawnSync(
    'python3',
    ['-I', join(root, 'tools/guard.py'), '--root', dir, '--previous', join(dir, 'previous')]
      .concat(touchesItems ? ['--touches-items'] : [])
      .concat(join(release.dir, 'release.sql')),
    { encoding: 'utf8' },
  );
  // What the guard says is about the files of the release, which anyone can read.
  if (done.status !== 0) throw new Stop(`the guard refuses ${release.version}: ${done.stderr?.trim() || 'it did not run'}`);
}

const releaseDatabase = (release) => {
  const db = migrated(release.migrations);
  load(db, release.sql);
  return db;
};

// ---------------------------------------------------------------------------
// The approval. GitHub asks for it only if the environment says so: both are asked of GitHub itself.

const setting = (target) =>
  ` Nothing changed. Look at Settings, Environments, ${target} of the repository: "Required reviewers" must be ticked, ` +
  'with you in it, and saved with "Save protection rules".';

/** The environment of the target asks for a reviewer. */
export function checkReviewers(target) {
  const rules = ask(() => api(`environments/${target}`), setting(target))?.protection_rules;
  if (!Array.isArray(rules) || !rules.some((rule) => rule?.type === 'required_reviewers')) {
    throw new Stop(`the environment ${target} does not ask for a reviewer before a load.${setting(target)}`);
  }
}

/** This run was approved for the environment of the target, and by no earlier attempt of it. */
export function checkApproval(target) {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  if (attempt !== '1') {
    throw new Stop(
      'this run was started a second time, and an approval of the first would count for it. Nothing changed. Start a new run.',
    );
  }
  const reviews = ask(() => api(`actions/runs/${run}/approvals`), setting(target));
  const approved =
    Array.isArray(reviews) &&
    reviews.some(
      (review) =>
        review?.state === 'approved' &&
        Array.isArray(review.environments) &&
        review.environments.some((e) => String(e?.name).toLowerCase() === target),
    );
  if (!approved) {
    throw new Stop(`GitHub records no approval of this run for the environment ${target}.${setting(target)}`);
  }
}

// ---------------------------------------------------------------------------
// The database as it is

const INTERNAL = /^(?:sqlite_|d1_|_cf_)/;

/** What the database is made of, which migrations it ran, and which releases were loaded into it. No other row. */
export function readState(db) {
  const [all] = db.query('SELECT type, name, sql FROM sqlite_master ORDER BY type, name');
  const has = (name) => all.some((o) => o.type === 'table' && o.name === name);
  // Both in one call where both are there: each call of wrangler takes seconds.
  const asked = [
    has('d1_migrations') && 'SELECT name FROM d1_migrations ORDER BY id',
    has('DataRelease') && 'SELECT version, state, dataSha256 FROM DataRelease ORDER BY releaseID',
  ];
  const results = asked.some(Boolean) ? db.query(asked.filter(Boolean).join('; ')) : [];
  const [applied, markers] = asked.map((sql) => (sql ? results.shift() : []));
  return { objects: all.filter((o) => !INTERNAL.test(o.name)), applied: applied.map((m) => m.name), markers };
}

/** The release of the last finished load, and the one of a load that did not finish. */
export function markerState(markers) {
  const newest = markers.at(-1);
  const loaded = markers.filter((m) => m.state === 'loaded').at(-1);
  const unfinished = newest?.state === 'loading' ? newest : null;
  for (const marker of [loaded, unfinished]) {
    if (marker && !VERSION.test(marker.version)) throw new Stop('the database names a version that is no release');
  }
  return { live: loaded?.version ?? null, unfinished: unfinished?.version ?? null };
}

/**
 * Where the database is not what its migrations make. Of a table of the items only the columns count: the item table
 * there is older than the migrations. Names that no migration has are counted, never printed.
 */
export function checkSchema(objects, expected, keys, { names = false } = {}) {
  const loose = new Set([...keys.live, ...keys.unowned]);
  const made = expected.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL').all()
    .filter((o) => !INTERNAL.test(o.name));
  const known = new Map(made.map((o) => [`${o.type} ${o.name}`, o]));
  const problems = [];
  const unknown = objects.filter((o) => o.sql && o.type !== 'view' && !known.has(`${o.type} ${o.name}`));
  // An index of your own only finds rows, unless it says that something stands there once.
  const counted = unknown.filter(
    (o) => o.type !== 'index' || (/^\s*create\s+unique/i.test(o.sql) && !loose.has(o.tbl_name)),
  );
  for (const type of ['table', 'trigger', 'index']) {
    const found = counted.filter((o) => o.type === type);
    if (!found.length) continue;
    const word = { table: 'table', trigger: 'trigger', index: 'unique index' }[type];
    const plural = found.length === 1 ? word : { table: 'tables', trigger: 'triggers', index: 'unique indexes' }[type];
    problems.push(
      `${found.length} ${plural} that no migration makes${names ? ` (${found.map((o) => o.name).join(', ')})` : ''}`,
    );
  }

  const copy = new DatabaseSync(':memory:');
  copy.exec('PRAGMA foreign_keys = OFF');
  const live = new Map(objects.map((o) => [`${o.type} ${o.name}`, o]));
  for (const type of ['table', 'index', 'trigger']) {
    for (const [id, object] of known) {
      if (object.type !== type) continue;
      const there = live.get(id);
      if (!there) {
        if (type !== 'index' || !loose.has(object.tbl_name)) problems.push(`${id} is missing`);
        continue;
      }
      try {
        copy.exec(there.sql);
      } catch {
        problems.push(`${id} is not as the migrations make it`);
      }
    }
  }
  if (problems.length) return problems;

  const diff = compare(snapshot(expected, keys, { old: true }), snapshot(copy, keys, { old: true }));
  for (const { table, column } of diff.columnsRemoved) problems.push(`the column ${table}.${column} is missing`);
  const strict = (table) => !loose.has(table);
  for (const table of new Set(diff.columnsAdded.map((c) => c.table).filter(strict))) {
    problems.push(`${table} has a column that no migration makes`);
  }
  for (const { table, column } of diff.columnsChanged.filter((c) => strict(c.table))) {
    problems.push(`the column ${table}.${column} is not as the migrations make it`);
  }
  for (const { what } of diff.rulesChanged) {
    const table = what.split(/[.,]/)[0];
    if (what.startsWith('index ')) {
      if (strict(known.get(what)?.tbl_name)) problems.push(`${what} is not as the migrations make it`);
    } else if (strict(table)) problems.push(`the rules of ${table} are not as the migrations make them`);
  }
  for (const what of diff.otherChanged.filter((w) => w.startsWith('trigger '))) {
    problems.push(`${what} is not as the migrations make it`);
  }
  return [...new Set(problems)];
}

/** All rows of the given tables. The number of rows is asked too, so that a cut answer is noticed. */
export function readRows(db, tables) {
  const rows = {};
  for (let at = 0; at < tables.length; at += TABLES) {
    const chunk = tables.slice(at, at + TABLES);
    const results = db.query(chunk.map((t) => `SELECT COUNT(*) AS n FROM "${t}"; SELECT * FROM "${t}"`).join('; '));
    chunk.forEach((table, i) => {
      if (results[2 * i + 1].length !== results[2 * i][0].n) {
        throw new Stop(`Reading ${table}: not every row came back.`);
      }
      rows[table] = results[2 * i + 1];
    });
  }
  return rows;
}

/** A copy in memory: the tables of these migrations with these rows. */
export function copyOf(migrations, rows) {
  const db = migrated(migrations);
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    for (const [table, list] of Object.entries(rows)) {
      db.exec(`DELETE FROM "${table}"`);
      if (!list.length) continue;
      const columns = Object.keys(list[0]);
      const insert = db.prepare(
        `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      );
      for (const row of list) insert.run(...columns.map((c) => row[c]));
    }
  } catch (err) {
    throw new Stop(`the rows of the database cannot be copied: ${kindOf(err.message)}.`);
  }
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

const releaseTables = (db, keys) => {
  const there = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((o) => o.name));
  return Object.keys(keys.release).filter((t) => there.has(t));
};
const foreignKeys = (db, table) => db.prepare(`PRAGMA foreign_key_list("${table}")`).all();

// ---------------------------------------------------------------------------
// What decides

const byId = (rows = []) => {
  const map = new Map();
  for (const row of rows) map.set(row.id, [...(map.get(row.id) ?? []), row]);
  return map;
};

/**
 * The rows of another source than the SRD, and every row that hangs on one, through every parent: a load could change or
 * delete them. By table, as rows of the snapshot.
 */
export function foreignRows(snap, db, keys) {
  const srd = JSON.stringify([SRD]);
  const found = new Map(); // table → Map(id → row)
  const add = (table, row) => {
    if (!found.has(table)) found.set(table, new Map());
    const rows = found.get(table);
    if (rows.has(row)) return false;
    rows.set(row, row.id);
    return true;
  };
  const tables = Object.entries(snap.tables).filter(([name]) => name !== 'Source' && keys.release[name]);
  for (const [name, table] of tables) {
    for (const row of table.rows) {
      if (row.values.sourceID !== undefined && row.values.sourceID !== srd) add(name, row);
    }
  }
  for (let more = true; more; ) {
    more = false;
    for (const [name, table] of tables) {
      for (const fk of foreignKeys(db, name)) {
        if (fk.table === 'Source' || !found.has(fk.table)) continue;
        const parents = new Set(found.get(fk.table).values());
        for (const row of table.rows) {
          if (parents.has(row.values[fk.from]) && add(name, row)) more = true;
        }
      }
    }
  }
  return new Map([...found].map(([name, rows]) => [name, [...rows.keys()]]));
}

/**
 * How the database differs from a release, table by table, as numbers. Only tables it has count; a source of your own,
 * which your items may name, is no difference.
 */
export function drift(release, live) {
  const diff = compare(release, live);
  const found = {};
  for (const [table, t] of Object.entries(diff.tables)) {
    if (!release.tables[table] || !live.tables[table]) continue;
    const added = table === 'Source' ? 0 : t.added.length;
    if (added || t.removed.length || t.changed.length) {
      found[table] = { added, removed: t.removed.length, changed: t.changed.length };
    }
  }
  return found;
}

/**
 * Every row of the database that a load takes away or writes over, as the database holds it: the rows that `after` does
 * not have with the same values. One text for the whole set, in an order that does not depend on how the rows were read.
 * It is only ever given to the HMAC of plan(): it holds your rows.
 */
export function goingRows(before, after) {
  const tables = Object.keys(before.tables).sort().map((table) => {
    const { rows } = before.tables[table];
    // The columns of the database: one that a migration adds holds nothing of yours yet.
    const columns = Object.keys(rows[0]?.values ?? {}).sort();
    const text = (row) => JSON.stringify(columns.map((c) => [c, row.values[c] ?? null]));
    const stay = new Map(); // a row of after → how often it is there
    for (const row of after.tables[table]?.rows ?? []) stay.set(text(row), (stay.get(text(row)) ?? 0) + 1);
    const going = rows.map(text).filter((row) => {
      const left = stay.get(row) ?? 0;
      stay.set(row, left - 1);
      return left <= 0;
    });
    return [table, going.sort()];
  });
  return JSON.stringify(tables.filter(([, going]) => going.length));
}

const OTHER = 'a value no release has';

/**
 * The difference between the database and what a load would make of it, with only what a release may show. `release` is
 * the snapshot of the release the database holds (null for none), `chosen` of the one to be loaded. A row that goes and
 * that no release takes away is yours: such rows are counted, by table, and never shown.
 */
export function shownDiff(diff, release, chosen) {
  const own = new Map(); // table → the rows of the database that no release knows and that would be removed
  const unnamed = {}; // table → changed or added rows without a name in either release
  const shown = { ...diff, tables: {}, lost: [] };
  const bare = (row) => ({ label: row.label, shown: {} });
  for (const [table, t] of Object.entries(diff.tables)) {
    const was = byId(release?.tables[table]?.rows);
    const now = byId(chosen.tables[table]?.rows);
    const closest = (rows, row) =>
      rows?.find((r) => Object.keys(r.values).every((c) => r.values[c] === row.values[c])) ?? rows?.[0];
    const removed = [...t.removed];
    const added = [...t.added];
    const changed = [];
    for (const pair of t.changed) {
      const [a, b] = pair.rows;
      // Two rows that compare() put together although their keys differ: a row of your own must not hide in a change.
      if (a.id !== b.id && !was.has(a.id)) {
        removed.push(a);
        added.push(b);
        continue;
      }
      const old = closest(was.get(a.id), a);
      const next = closest(now.get(b.id), b);
      if (!old && !next) {
        unnamed[table] = (unnamed[table] ?? 0) + 1;
        continue;
      }
      const side = (row, live, column) =>
        row && row.values[column] === live.values[column] ? row.shown[column] : OTHER;
      changed.push({
        label: (next ?? old).label,
        columns: pair.columns.map((c) => ({ ...c, before: side(old, a, c.name), after: side(next, b, c.name) })),
      });
    }

    const gone = [];
    for (const [id, rows] of byId(removed)) {
      const taken = Math.min(rows.length, Math.max(0, (was.get(id)?.length ?? 0) - (now.get(id)?.length ?? 0)));
      for (let i = 0; i < taken; i++) gone.push(bare(was.get(id)[i]));
      if (rows.length > taken) own.set(table, [...(own.get(table) ?? []), ...rows.slice(taken)]);
    }
    const come = [];
    for (const row of added) {
      const known = now.get(row.id)?.[0];
      if (known) come.push(bare(known));
      else unnamed[table] = (unnamed[table] ?? 0) + 1;
    }
    if (come.length || gone.length || changed.length) {
      shown.tables[table] = { added: come, removed: gone, changed };
      for (const row of changed) {
        for (const c of row.columns.filter((c) => c.lost)) {
          shown.lost.push({ table, label: row.label, column: c.name, before: c.before });
        }
      }
    }
  }
  return { shown, own, unnamed };
}

/** The columns of the item tables, and of the item tables nobody owns, that point to a row of a release table. */
export function itemLinks(db, keys) {
  return [...keys.live, ...keys.unowned].flatMap((table) =>
    foreignKeys(db, table)
      .filter((fk) => keys.release[fk.table])
      .map((fk) => ({
        table,
        column: fk.from,
        parent: fk.table,
        to: fk.to ?? db.prepare(`PRAGMA table_info("${fk.table}")`).all().find((c) => c.pk).name,
      })),
  );
}

/** The ids that a load takes away, or gives to another thing: by the natural keys before and after. */
export function movedIds(before, after, keys, links) {
  const keyMap = (db, { parent, to }) =>
    new Map(
      db.prepare(`SELECT "${to}" AS id, ${keyExpression(db, keys, parent)} AS k FROM "${parent}"`).all()
        .map((r) => [r.id, r.k]),
    );
  return links.map((link) => {
    const now = keyMap(after, link);
    const old = [...keyMap(before, link)];
    return {
      ...link,
      gone: old.filter(([id]) => !now.has(id)).map(([id]) => id),
      moved: old.filter(([id, key]) => now.has(id) && now.get(id) !== key).map(([id]) => id),
    };
  });
}

/**
 * Counts of the item tables, asked of the database itself: only numbers come back. For each table its rows and its links;
 * for each link how many point nowhere, to an id of `gone`, or to an id of `moved`.
 */
export function countItems(db, tables, links) {
  const asked = tables.map((table) => {
    const columns = links.filter((l) => l.table === table).map((l) => l.column);
    const counts = columns.map((c, i) => `, COUNT("${c}") AS c${i}, SUM("${c}") AS s${i}`).join('');
    return `SELECT COUNT(*) AS n${counts} FROM "${table}"`;
  });
  for (const { table, column, parent, to, gone, moved } of links) {
    const count = (where) => asked.push(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${column}" ${where}`);
    count(`NOT IN (SELECT "${to}" FROM "${parent}")`);
    for (const ids of [gone, moved]) count(`IN (${ids.length ? ids.map(quote).join(', ') : 'NULL'})`);
  }
  const results = db.query(asked.join('; '), 'Counting what the items point to');
  const sum = (offset) => links.reduce((n, _, i) => n + results[tables.length + 3 * i + offset][0].n, 0);
  return {
    tables: Object.fromEntries(tables.map((t, i) => [t, JSON.stringify(results[i][0])])),
    nowhere: sum(0),
    gone: sum(1),
    moved: sum(2),
  };
}

/** Why a plan may not be applied. Empty when it may. */
export function gates({ live, version, drifted, own, items, touched }, allowed) {
  const stops = [];
  const since = live ? `since ${live}` : `from ${version}`;
  if (drifted && !allowed.drift) {
    stops.push(
      `The database ${live ? `was changed by hand ${since}` : `differs ${since}, and no release was rolled out into it`}. ` +
        'Read what differs; to overwrite it, start again with accept_drift.',
    );
  }
  const removed = Object.values(own).reduce((a, b) => a + b, 0);
  const where = Object.entries(own).map(([t, n]) => `${t}: ${n}`).join(', ');
  if (removed && !(allowed.drift && allowed.removed === removed)) {
    stops.push(
      `${many(removed, 'row')} that no release knows would be removed (${where}). ` +
        `To remove them, start again with accept_drift and accept_removed set to ${removed}.`,
    );
  } else if (allowed.removed !== null && allowed.removed !== removed) {
    stops.push(
      `accept_removed is ${allowed.removed}, but ${many(removed, 'row')} that no release knows would be removed.`,
    );
  }
  if (items.gone) {
    stops.push(
      `${many(items.gone, 'link')} of item rows point to a row that would be gone. There is no way past this: ` +
        'change those items first, or choose a release that keeps the row.',
    );
  }
  if (items.moved && !touched.length) {
    stops.push(
      `${many(items.moved, 'link')} of item rows would point to something else, and no release on the way was ` +
        'allowed to touch items. There is no way past this.',
    );
  }
  if ((items.moved || touched.length) && !allowed.itemsExported) {
    stops.push(
      `${touched.length ? `${touched.join(', ')} was allowed to touch items.` : 'What the items point to changes.'} ` +
        'Export your items first (docs/rollout.md), then start again with items_exported.',
    );
  }
  return stops;
}

// ---------------------------------------------------------------------------
// plan

const countTable = (head, rows) =>
  [`| Table | ${head.join(' | ')} |`, `| --- |${' --- |'.repeat(head.length)}`].concat(
    rows.map(([table, ...n]) => `| ${table} | ${n.join(' | ')} |`),
  );

const sorted = (rows) =>
  JSON.stringify(Object.entries(rows).map(([t, list]) => [t, list.map((r) => JSON.stringify(r)).sort()]));

/**
 * Reads, compares and decides; writes nothing. Returns the report, the reasons to stop, the digest of what the approval
 * is for, and what apply needs. `planKey` makes the digest hold to your rows without telling anything about them; plan
 * and apply give the same digest only with the same key.
 */
export async function plan(options) {
  const { version, target, db, source, keys = readKeys(), allowed, tmp, wait, say, names = false } = options;
  const { planKey = randomBytes(32) } = options;
  if (!VERSION.test(version ?? '')) throw new Stop('the version is written like v1.2.0');
  if (db.remote && process.env.GITHUB_ACTIONS) checkReviewers(target);
  const chosen = readVersion(source, version);
  let state = readState(db);
  const { live, unfinished } = markerState(state.markers);
  const higher = [live, unfinished].filter(Boolean).find((v) => major(v) > major(version));
  if (higher) {
    throw new Stop(
      `${version} has a lower first number than ${higher}, which the database holds or was loading: ` +
        'tables or columns changed between them, and a rollout does not take that back.',
    );
  }
  const others = new Map([[version, chosen]]);
  const release = (v) => {
    if (!others.has(v)) others.set(v, readVersion(source, v));
    return others.get(v);
  };

  const sqlByName = new Map(
    [live, unfinished, version]
      .filter(Boolean)
      .flatMap((v) => release(v).migrations.map(([name, sql]) => [basename(name), sql])),
  );
  if (!state.applied.length && state.objects.some((o) => o.type === 'table')) {
    throw new Stop('the database has tables, but no record of the migrations it ran (d1_migrations). Nothing changed.');
  }
  const strange = state.applied.filter((name) => !sqlByName.has(name)).length;
  if (strange) throw new Stop(`the database ran ${many(strange, 'migration')} that none of these releases has`);
  const ran = state.applied.map((name) => [name, sqlByName.get(name)]);
  const pending = chosen.migrations.filter(([name]) => !state.applied.includes(basename(name)));
  const expected = migrated(ran);
  const problems = checkSchema(state.objects, expected, keys, { names });
  if (problems.length) {
    throw new Stop(`the database is not what its migrations make: ${problems.join('; ')}. Nothing changed.`);
  }

  // The releases between the one the database holds and the chosen one, in either direction.
  const [low, high] = live ? [live, version].sort(byVersion) : [null, version];
  const touched = source
    .versions()
    .filter((v) => (!low || byVersion(v, low) > 0) && byVersion(v, high) <= 0)
    .sort(byVersion)
    .filter((v) => release(v).manifest.touchesItems);
  guard(chosen, state.applied, touched.length > 0, tmp);

  const tables = releaseTables(expected, keys);
  let rows = readRows(db, tables);
  if (unfinished) {
    say(`A load of ${unfinished} did not finish. Reading the database again in five minutes.`);
    await wait(WAIT);
    const again = readState(db);
    const second = readRows(db, tables);
    if (JSON.stringify(again) !== JSON.stringify(state) || sorted(second) !== sorted(rows)) {
      throw new Stop('the database changed within five minutes: something is still writing to it. Nothing changed.');
    }
    [state, rows] = [again, second];
  }

  const before = copyOf(ran, rows);
  const liveSnap = snapshot(before, keys, { old: true });
  const chosenSnap = snapshot(releaseDatabase(chosen), keys, { old: true });
  const report = [];
  const detail = [
    `- The database holds: ${live ?? 'no release that a rollout loaded'}`,
    ...(unfinished ? [`- A load of ${unfinished} did not finish. Two reads five minutes apart were the same.`] : []),
    `- Migrations to run: ${pending.map(([n]) => basename(n)).join(', ') || 'none'}`,
    `- Releases on the way that were allowed to touch items: ${touched.join(', ') || 'none'}`,
    '',
  ];
  const named = []; // your own rows by name: for --names, on your own computer, never in the report
  let rowsMac = null; // the HMAC of the rows that a load takes away or writes over
  const done = (stops, extra = {}) => {
    report.push(`## Plan: ${version} into ${target}`, '');
    report.push(
      ...(stops.length
        ? ['**Stopped. Nothing changed.**', '', ...stops.map((s) => `- ${s}`)]
        : ['**Nothing stands in the way.** Nothing has changed yet.']),
      '',
      ...detail,
    );
    const digest = sha256(JSON.stringify([report, chosen.manifest.files, state.applied, state.markers, rowsMac]));
    return { report: report.join('\n'), stops, digest, named, ...extra };
  };

  const foreign = foreignRows(liveSnap, before, keys);
  if (foreign.size) {
    const counts = [...foreign].map(([t, list]) => `${t}: ${many(list.length, 'row')}`).join(', ');
    const overwritten = [...foreign].flatMap(([table, list]) => {
      const inRelease = byId(chosenSnap.tables[table]?.rows);
      return list.filter((r) => inRelease.has(r.id)).map((r) => `- ${table}: ${inRelease.get(r.id)[0].label}`);
    });
    if (overwritten.length) {
      detail.push(`### Your own rows with a key of ${version}: a load would overwrite them`, '');
      detail.push(...overwritten.sort(), '');
    }
    for (const [table, list] of foreign) named.push(...list.map((r) => `${table}: ${r.label}`));
    return done([
      `${counts} are not from the SRD, and a load could change or delete them. ` +
        `\`node tools/rollout.mjs plan ${version} --target ${target} --remote --names\` on your own computer names them. ` +
        'Save and delete them, or ask for tables of their own.',
    ]);
  }

  const after = copyOf(ran, rows);
  try {
    for (const [, sql] of pending) after.exec(sql);
    load(after, chosen.sql);
  } catch (err) {
    // The table is said only if it is one that a release fills: never the row.
    const table = /UNIQUE constraint failed: (\w+)\./.exec(err.message)?.[1];
    const where = table && Object.hasOwn(keys.release, table) ? `, in the table ${table}` : '';
    return done([`A load of ${version} into a copy of the database fails: ${kindOf(err.message)}${where}.`]);
  }

  const liveRelease = live ? snapshot(releaseDatabase(release(live)), keys, { old: true }) : null;
  const afterSnap = snapshot(after, keys, { old: true });
  rowsMac = createHmac('sha256', planKey).update(goingRows(liveSnap, afterSnap)).digest('hex');
  const drifted = drift(liveRelease ?? chosenSnap, liveSnap);
  if (Object.keys(drifted).length) {
    detail.push(
      live ? `### Changed by hand since ${live}` : `### Differences from ${version}, before the first rollout`,
      '',
      ...countTable(
        ['only in the database', 'only in the release', 'different'],
        Object.entries(drifted).map(([t, n]) => [t, n.added, n.removed, n.changed]),
      ),
      '',
    );
  }
  const { shown, own, unnamed } = shownDiff(compare(liveSnap, afterSnap), liveRelease, chosenSnap);
  const ownCounts = Object.fromEntries([...own].map(([t, list]) => [t, list.length]));
  if (own.size) {
    detail.push('### Rows of yours that would be removed: no release knows them', '');
    detail.push(...countTable(['rows'], Object.entries(ownCounts)), '');
    for (const [table, list] of own) named.push(...list.map((r) => `${table}: ${r.label}`));
  }
  for (const [table, n] of Object.entries(unnamed)) {
    detail.push(`- ${table}: ${many(n, 'more row')} that ${n === 1 ? 'changes' : 'change'} and that no release names`, '');
  }

  const links = movedIds(before, after, keys, itemLinks(expected, keys));
  const itemTables = [...keys.live, ...keys.unowned].filter((t) =>
    state.objects.some((o) => o.type === 'table' && o.name === t),
  );
  const items = itemTables.length ? countItems(db, itemTables, links) : { tables: {}, gone: 0, moved: 0, nowhere: 0 };
  detail.push(
    '### What your items point to',
    '',
    items.gone || items.moved
      ? `After the load, ${many(items.gone, 'link')} of item rows would point nowhere and ${items.moved} to something else.`
      : 'The same after the load as before.',
    '',
  );

  const list = render(shown, afterSnap, liveRelease ?? chosenSnap);
  detail.push(
    `### What the load would change`,
    '',
    list.length > LIST
      ? `${list.slice(0, LIST)}\n\n(Cut here. The release page of ${version} says what differs from the release before.)`
      : list,
  );
  const stops = gates({ live, version, drifted: Object.keys(drifted).length > 0, own: ownCounts, items, touched }, allowed);
  return done(stops, { chosen, state, sqlByName, before, items, itemTables, pending, live });
}

// ---------------------------------------------------------------------------
// apply and verify

/** Where the database is not the release: the marker, and how many rows of each table differ. */
export function verify({ db, chosen, sqlByName, keys = readKeys() }) {
  const state = readState(db);
  const problems = [];
  const newest = state.markers.at(-1);
  const sha = chosen.manifest.files['data.tar.gz'];
  if (newest?.state !== 'loaded' || newest.version !== chosen.version || newest.dataSha256 !== sha) {
    problems.push(`the newest row of DataRelease is not "loaded ${chosen.version}"`);
  }
  const all = new Map([...sqlByName, ...chosen.migrations.map(([n, sql]) => [basename(n), sql])]);
  if (state.applied.some((name) => !all.has(name))) throw new Stop('the database ran a migration this release has not');
  const ran = state.applied.map((name) => [name, all.get(name)]);
  const release = snapshot(releaseDatabase(chosen), keys, { old: true });
  const tables = releaseTables(migrated(ran), keys).filter((t) => release.tables[t]);
  const after = copyOf(ran, readRows(db, tables));
  for (const [table, n] of Object.entries(drift(release, snapshot(after, keys, { old: true })))) {
    problems.push(`${table}: ${n.added} rows too many, ${n.removed} missing, ${n.changed} different`);
  }
  return { problems, after };
}

export async function apply(options) {
  const { db, target, keys = readKeys(), approved, runId, tmp, emit, bookmark } = options;
  // Before anything is written to a live database.
  if (db.remote) checkApproval(target);
  const planned = await plan({ ...options, keys });
  emit(planned.report);
  if (planned.stops.length) throw new Stop('the plan says no. Nothing changed.');
  if (approved !== undefined && planned.digest !== approved) {
    throw new Stop(
      'this plan is not the one that was approved: the database or the releases changed in between. ' +
        'Nothing changed. Start the rollout again.',
    );
  }
  const { chosen, sqlByName, before, items, itemTables, pending, live } = planned;
  const { version } = chosen;
  if (bookmark) {
    emit(
      `Time Travel bookmark from before this rollout: \`${db.bookmark()}\` (the last way back, see docs/rollout.md).`,
    );
  }

  if (pending.length) {
    try {
      db.migrate(chosen.migrations);
    } catch (err) {
      if (!(err instanceof Stop)) throw err;
      throw new Stop(
        `${err.message} The load did not start, so no row of the load is written. Migrations that ran before the one that ` +
          'failed stay. Fix the cause, then start the rollout again.',
      );
    }
  }
  const rows = Object.values(chosen.manifest.rows).reduce((a, b) => a + b, 0);
  if (!Number.isInteger(rows)) throw new Stop(`release ${version}: the manifest has no numbers of rows`);
  db.query(
    'INSERT INTO DataRelease (version, state, dataSha256, rowsExpected, rowsFound) ' +
      `VALUES (${quote(version)}, 'loading', ${quote(chosen.manifest.files['data.tar.gz'])}, ${rows}, NULL)`,
    'Writing that the load starts',
  );
  // wrangler does not send a file again that it has sent before: the first line makes each run's file its own.
  const file = join(mkdtempSync(join(tmp, 'load-')), 'release.sql');
  writeFileSync(file, Buffer.concat([Buffer.from(`-- rollout ${runId}\n`), readFileSync(join(chosen.dir, 'release.sql'))]));
  try {
    db.loadFile(file);
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    throw new Stop(`${err.message} The database holds either the old or the new rows. Start the rollout again.`);
  }

  const back = live && live !== version ? `Roll out ${live}, the version before.` : 'See docs/rollout.md.';
  let problems;
  try {
    const found = verify({ db, chosen, sqlByName, keys });
    problems = found.problems;
    if (itemTables.length) {
      const count = problems.length;
      const links = movedIds(before, found.after, keys, itemLinks(found.after, keys));
      const now = countItems(db, itemTables, links);
      const changed = itemTables.filter((t) => items.tables[t] !== now.tables[t]).length;
      if (changed || now.nowhere || now.gone || now.moved !== items.moved) {
        problems.push(
          `the items are not as before: ${many(changed, 'table')} with other counts, ` +
            `${now.nowhere + now.gone} links point nowhere, ${now.moved} to something else (the plan said ${items.moved})`,
        );
      }
      const said = items.moved ? `${items.moved} links differ, as the plan said` : 'same';
      emit(`Items: ${problems.length > count ? 'not as before, see below' : said}.`);
    }
  } catch (err) {
    const why = err instanceof Stop ? err.message : `An unexpected error (${err.constructor.name}).`;
    throw new Stop(
      `the load ran, but the database could not be read back and compared. ${why} ` +
        'Start the rollout again: it reads the database anew, and loads and compares once more.',
    );
  }
  if (problems.length) {
    throw new Stop(`the load ran, but the database differs from ${version}: ${problems.join('; ')}. ${back}`);
  }
  emit(`**${version} is live.** The database is the same as the release.`);
}

// ---------------------------------------------------------------------------

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      target: { type: 'string' },
      remote: { type: 'boolean' },
      local: { type: 'string' },
      releases: { type: 'string' },
      'accept-drift': { type: 'string', default: 'false' },
      'accept-removed': { type: 'string', default: '' },
      'items-exported': { type: 'string', default: 'false' },
      approved: { type: 'string' },
      names: { type: 'boolean' },
    },
  });
  const [command, version] = positionals;
  if (!['plan', 'apply', 'verify'].includes(command) || positionals.length !== 2) {
    throw new Stop('use: plan|apply|verify <version> --target production|staging (--remote | --local <folder>)');
  }
  if (!VERSION.test(version)) throw new Stop('the version is written like v1.2.0');
  // Nothing says "remote" by itself.
  if (Boolean(values.remote) === Boolean(values.local)) throw new Stop('say either --remote or --local <folder>');
  if (values.releases && values.remote) throw new Stop('--releases goes with --local only');
  const inActions = Boolean(process.env.CI || process.env.GITHUB_ACTIONS);
  if (values.names && inActions) throw new Stop('--names is for your own computer: the logs of a workflow are public');
  if (command === 'apply' && values.remote && !(process.env.GITHUB_ACTIONS && values.approved)) {
    throw new Stop('a live database is only loaded by the rollout workflow, after its approval (--approved)');
  }
  const flag = (name) => {
    if (!['true', 'false'].includes(values[name])) throw new Stop(`--${name} is true or false`);
    return values[name] === 'true';
  };
  if (!/^\d*$/.test(values['accept-removed'])) throw new Stop('accept_removed is a number');
  const allowed = {
    drift: flag('accept-drift'),
    itemsExported: flag('items-exported'),
    removed: values['accept-removed'] === '' ? null : Number(values['accept-removed']),
  };

  // The token of Cloudflare goes to wrangler and to nothing else that runs from here.
  const secrets = {};
  for (const name of Object.keys(process.env).filter((n) => n.startsWith('CLOUDFLARE_'))) {
    secrets[name] = process.env[name];
    delete process.env[name];
  }

  // The key of the digest. Like the token of Cloudflare, no other program is given it.
  const planKey = process.env.PLAN_KEY ?? '';
  delete process.env.PLAN_KEY;
  if (process.env.GITHUB_ACTIONS && command !== 'verify' && planKey.length < 32) {
    throw new Stop(
      'the secret PLAN_KEY is missing or shorter than 32 characters. Make one with a password manager or ' +
        '`openssl rand -hex 32`, and save it under Settings, Secrets and variables, Actions, as a repository secret. ' +
        'Nothing changed.',
    );
  }

  const tmp = mkdtempSync(join(tmpdir(), 'rollout-'));
  const emit = (text) => {
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
  };
  try {
    const db = openDatabase({ run: wrangler(secrets), target: values.target, local: values.local, tmp });
    const source = values.releases ? folderReleases(resolve(values.releases)) : githubReleases(tmp);
    const options = {
      version,
      target: values.target,
      db,
      source,
      allowed,
      planKey: planKey || undefined, // on your own computer a key of its own for each run
      tmp,
      say: (text) => console.log(text),
      wait: (ms) => new Promise((done) => setTimeout(done, ms)),
      names: values.names,
    };
    if (command === 'plan') {
      const result = await plan(options);
      emit(result.report);
      if (values.names && result.named.length) {
        console.log(`\nYour rows that stand in the way:\n${result.named.map((n) => `  ${n}`).join('\n')}`);
      }
      if (result.stops.length) process.exitCode = 1;
      else if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `digest=${result.digest}\n`);
      else console.log(`Digest of this plan: ${result.digest}`);
    } else if (command === 'apply') {
      await apply({
        ...options,
        approved: values.approved,
        runId: `${process.env.GITHUB_RUN_ID ?? 'local'}-${process.env.GITHUB_RUN_ATTEMPT ?? Date.now()}`,
        bookmark: values.remote,
        emit,
      });
    } else {
      const chosen = readVersion(source, version);
      // A database that was rolled back keeps the migrations of the newer releases.
      const newest = readVersion(source, source.versions().sort(byVersion).at(-1));
      const sqlByName = new Map(newest.migrations.map(([name, sql]) => [basename(name), sql]));
      const { problems } = verify({ db, chosen, sqlByName });
      if (problems.length) throw new Stop(`the database differs from ${version}: ${problems.join('; ')}`);
      emit(`The database is the same as ${version}.`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    // Any other error than a Stop may quote what it read: only where it came from is said.
    const line = /rollout\.mjs:(\d+)/.exec(err.stack ?? '')?.[1];
    const text =
      err instanceof Stop
        ? `Stopped: ${err.message}`
        : `Stopped: an unexpected error (${err.constructor.name}${line ? `, tools/rollout.mjs line ${line}` : ''}).`;
    console.error(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
    process.exit(1);
  }
}
