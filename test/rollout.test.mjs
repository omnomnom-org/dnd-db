// tools/rollout.mjs. Most tests give it a wrangler of their own that works on a SQLite file in memory; what D1 itself does is
// not in them. The last test runs the installed wrangler on a local D1. Every row that is "yours" here is invented.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { load } from '../tools/compare.mjs';
import { makeRelease, statements } from '../tools/release.mjs';
import {
  apply,
  databaseEntry,
  folderReleases,
  githubReleases,
  kindOf,
  openDatabase,
  plan,
  readRows,
  readVersion,
  shownDiff,
  Stop,
  wrangler,
} from '../tools/rollout.mjs';
import { root } from './data.mjs';

const MARKER = 'Zzyzx'; // stands in every invented row of your own; no output may hold it
const srd = "(SELECT sourceID FROM Source WHERE sourceAbbrev = 'SRD 5.2.1')";
const own = "(SELECT sourceID FROM Source WHERE sourceAbbrev = 'HB')";
const items = readFileSync(join(root, 'test/items.sql'), 'utf8');
const ITEM_TABLES = ['Item', 'ItemVariant', 'ItemAttunementReq', 'ItemSpell', 'MagicItemTable', 'MagicItemTableEntry'];
const MY_ITEM = `INSERT INTO Item (itemID, itemName, itemDescription, itemSlug) VALUES (9100, '${MARKER} blade', '${MARKER} text', '${MARKER}-blade');`;
const MY_SOURCE = `INSERT OR IGNORE INTO Source (sourceAbbrev, sourceName) VALUES ('HB', '${MARKER} homebrew');`;
const MY_MONSTER = `${MY_SOURCE}
INSERT INTO Monster (monsterName, monsterSlug, creatureTypeID, monsterAlignment, monsterAc, monsterHpAvg, monsterInitBonus,
    monsterStr, monsterDex, monsterCon, monsterInt, monsterWis, monsterCha, monsterPassivePerception, crValue, sourceID)
  SELECT '${MARKER} beast', '${MARKER}-beast', creatureTypeID, '${MARKER}', monsterAc, monsterHpAvg, monsterInitBonus,
    monsterStr, monsterDex, monsterCon, monsterInt, monsterWis, monsterCha, monsterPassivePerception, crValue, ${own}
  FROM Monster WHERE monsterSlug = 'aboleth';
-- Two rows that only hang on it, one of them two steps away.
INSERT INTO MonsterAction (monsterID, actionSection, sortOrder, actionName, actionDescription)
  SELECT (SELECT monsterID FROM Monster WHERE monsterSlug = '${MARKER}-beast'), actionSection, sortOrder, '${MARKER} bite',
    '${MARKER}' FROM MonsterAction WHERE monsterActionID = (SELECT min(monsterActionID) FROM MonsterActionDamage);
INSERT INTO MonsterActionDamage (monsterActionID, damageIndex, damageAvg, damageTypeID)
  SELECT (SELECT max(monsterActionID) FROM MonsterAction), damageIndex, damageAvg, damageTypeID
  FROM MonsterActionDamage WHERE monsterActionID = (SELECT min(monsterActionID) FROM MonsterActionDamage);`;
const MY_FEATURE = `INSERT INTO ClassFeature (featureSlug, classID, level, featureName, featureDescription, sortOrder)
  VALUES ('${MARKER}-trick', (SELECT classID FROM Class WHERE classSlug = 'bard'), 1, '${MARKER} trick', '${MARKER}', 99);`;

let tmp;
const sets = {}; // folders of releases, as folderReleases reads them
const releases = {}; // the folder of each release made
let base; // a database file that holds v1.0.0

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// A release of the repository with one change, on top of `previous`.
function make(name, previous, change, options) {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  for (const dir of ['migrations', 'seed']) cpSync(join(root, dir), join(repo, dir), { recursive: true });
  cpSync(join(root, 'tools/keys.json'), join(repo, 'tools/keys.json'), { recursive: true });
  change?.(repo);
  const out = join(tmp, 'made', name);
  const { version } = makeRelease({ root: repo, out, previous, commit: 'c0ffee', ...options });
  releases[name] = { dir: out, version };
  return out;
}

const edit = (repo, file, from, to) => {
  const path = join(repo, file);
  const text = readFileSync(path, 'utf8');
  assert.ok(from.test(text), `${file} has no ${from}`);
  writeFileSync(path, text.replace(from, to));
};

// A folder with v1.0.0 and the releases named, each under its number.
function set(name, ...names) {
  sets[name] = join(tmp, 'sets', name);
  mkdirSync(sets[name], { recursive: true });
  for (const made of ['v1', ...names]) symlinkSync(releases[made].dir, join(sets[name], releases[made].version));
}

class Died extends Error {}

/** wrangler, as far as the rollout uses it, on a database in memory. `hooks.before` and `.after` may break it. */
function fakeD1(file) {
  let db;
  if (file) {
    const copy = join(mkdtempSync(join(tmp, 'd1-')), 'db.sqlite');
    cpSync(file, copy);
    db = new DatabaseSync(copy);
  } else db = new DatabaseSync(':memory:');
  const hooks = {};
  const calls = [];
  const loaded = []; // the bytes of each file that was loaded
  const run = (args) => {
    const after = (flag) => args[args.indexOf(flag) + 1];
    let kind = 'bookmark';
    if (args[1] === 'execute') kind = args.includes('--file') ? 'load' : 'query';
    if (args[1] === 'migrations') kind = 'migrate';
    calls.push(kind);
    try {
      hooks.before?.(kind, db, args);
      let out = '';
      if (kind === 'query') {
        const asked = statements(`${after('--command')};`);
        out = JSON.stringify(asked.map((s) => ({ success: true, results: db.prepare(s).all() })));
      }
      if (kind === 'load') {
        loaded.push(readFileSync(after('--file'), 'utf8'));
        load(db, loaded.at(-1));
      }
      if (kind === 'bookmark') out = JSON.stringify({ bookmark: '00000001-00000002-abcdef' });
      if (kind === 'migrate') {
        db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)');
        const folder = join(dirname(after('--config')), 'migrations');
        for (const name of readdirSync(folder).sort()) {
          if (db.prepare('SELECT 1 FROM d1_migrations WHERE name = ?').get(name)) continue;
          load(db, readFileSync(join(folder, name), 'utf8'));
          db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name);
        }
      }
      hooks.after?.(kind, db);
      return { status: 0, stdout: out, stderr: '' };
    } catch (err) {
      if (err instanceof Died) throw err;
      return { status: 1, stdout: '', stderr: err.message };
    }
  };
  return { db, run, hooks, calls, loaded };
}

const NOTHING = { drift: false, removed: null, itemsExported: false };
const KEY = 'an invented key of 32 characters'; // PLAN_KEY of the tests

/** Everything a run says goes into `said`. */
function options(d1, version, { source = 'main', allowed = {}, remote = false, ...more } = {}) {
  const said = [];
  return {
    said,
    version,
    target: 'production',
    db: openDatabase({ run: d1.run, target: 'production', local: remote ? undefined : join(tmp, 'unused'), tmp }),
    planKey: KEY,
    source: folderReleases(sets[source]),
    allowed: { ...NOTHING, ...allowed },
    tmp,
    runId: 'test',
    emit: (text) => said.push(text),
    say: (text) => said.push(text),
    wait: async () => {},
    ...more,
  };
}

const rows = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));
const marker = (db) => rows(db, 'SELECT version, state FROM DataRelease ORDER BY releaseID DESC LIMIT 1')[0];
const dump = (db, tables) => JSON.stringify(tables.map((t) => rows(db, `SELECT * FROM "${t}"`)));
const markers = (db) => rows(db, 'SELECT count(*) AS n FROM DataRelease')[0].n;
const noMarker = (...texts) => assert.doesNotMatch(texts.flat().join('\n'), new RegExp(MARKER, 'i'));

const stopped = async (promise, pattern) => {
  const err = await promise.then(
    () => assert.fail('it did not stop'),
    (e) => e,
  );
  assert.ok(err instanceof Stop, err.stack);
  assert.match(err.message, pattern);
  noMarker(err.message);
  return err;
};
const oneStop = (result, pattern) => {
  assert.equal(result.stops.length, 1, result.stops.join('\n'));
  assert.match(result.stops[0], pattern);
  noMarker(result.report);
};

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'dnd-db-rollout-'));
  const v1 = make('v1', null);
  const changes = (repo) => {
    edit(repo, 'seed/01-reference.sql', /('Common', 'common', 1, )100,/, '$1110,');
    edit(
      repo,
      'seed/01-reference.sql',
      /$/,
      `\nINSERT INTO Language (languageName, languageKind, languageOrigin, sourceID) VALUES ('Testish', 'rare', NULL, ${srd}) ON CONFLICT (languageName) DO UPDATE SET languageKind = excluded.languageKind, languageOrigin = excluded.languageOrigin, sourceID = excluded.sourceID;\n`,
    );
  };
  make('next', v1, changes);
  make('breaking', v1, changes, { breaking: true });
  make('touches', v1, changes, { touchesItems: true });
  // Two rarities change places: the id that was Common is Uncommon after it, and what points to it means something else.
  const swap = (repo) =>
    writeFileSync(
      join(repo, 'migrations/0005_swap.sql'),
      [
        ['common', 'tmp', 'Tmp'],
        ['uncommon', 'common', 'Common'],
        ['tmp', 'uncommon', 'Uncommon'],
      ]
        .map(([from, to, name]) => `UPDATE Rarity SET raritySlug = '${to}', rarityName = '${name}' WHERE raritySlug = '${from}';`)
        .join('\n'),
    );
  make('swap', v1, swap);
  make('swapTouches', v1, swap, { touchesItems: true });
  const migration = (name, sql) => (repo) => writeFileSync(join(repo, 'migrations', name), sql);
  make('itemColumn', v1, migration('0005_item.sql', 'ALTER TABLE Item ADD COLUMN itemNote TEXT;\n'));
  make('renamed', v1, migration('0005_source.sql', "UPDATE Source SET sourceName = sourceName || '.' WHERE sourceAbbrev = 'HB';\n"));
  set('itemColumn', 'itemColumn');
  set('renamed', 'renamed');
  set('main', 'next');
  set('breaking', 'breaking');
  set('touches', 'touches');
  set('swap', 'swap');
  set('swapTouches', 'swapTouches');

  const d1 = fakeD1();
  await apply(options(d1, 'v1.0.0'));
  base = join(tmp, 'v1.sqlite');
  d1.db.prepare('VACUUM INTO ?').run(base);
});
after(() => rmSync(tmp, { recursive: true, force: true }));

describe('a rollout that goes through', () => {
  test('into an empty database: the migrations run, the release is live, and the bookmark is said first', async () => {
    const d1 = fakeD1();
    const first = await plan(options(d1, 'v1.0.0'));
    assert.deepEqual(first.stops, []);
    assert.deepEqual(rows(d1.db, 'SELECT name FROM sqlite_master'), [], 'a plan writes nothing');
    const run = options(d1, 'v1.0.0', { approved: first.digest, bookmark: true });
    await apply(run);
    assert.deepEqual(marker(d1.db), { version: 'v1.0.0', state: 'loaded' });
    assert.ok(run.said.some((s) => s.includes('00000001-00000002-abcdef')));
    assert.ok(d1.calls.indexOf('bookmark') < d1.calls.indexOf('migrate'));
    assert.match(run.said.at(-1), /v1\.0\.0 is live/);
  });

  test('the next release and back again: the list names what changes, and your items are as before', async () => {
    const d1 = fakeD1(base);
    d1.db.exec(items);
    const before = dump(d1.db, ITEM_TABLES);
    const up = await plan(options(d1, releases.next.version));
    assert.deepEqual(up.stops, []);
    assert.match(up.report, /Testish/);
    assert.match(up.report, /110/);
    assert.match(up.report, /The same after the load as before/);
    const run = options(d1, releases.next.version, { approved: up.digest });
    await apply(run);
    assert.ok(run.said.includes('Items: same.'));
    // The release as downloaded, with one line on top that makes the file of this run its own for wrangler.
    assert.equal(d1.loaded.at(-1), `-- rollout test\n${readFileSync(join(releases.next.dir, 'release.sql'), 'utf8')}`);
    assert.equal(marker(d1.db).version, releases.next.version);

    const back = options(d1, 'v1.0.0');
    await apply(back);
    assert.equal(marker(d1.db).version, 'v1.0.0');
    assert.equal(rows(d1.db, "SELECT count(*) AS n FROM Language WHERE languageName = 'Testish'")[0].n, 0);
    assert.equal(dump(d1.db, ITEM_TABLES), before);
  });

  test('only wrangler itself is given the token of Cloudflare, and never that of GitHub', () => {
    const bin = mkdtempSync(join(tmp, 'bin-'));
    writeFileSync(join(bin, 'npx'), '#!/bin/sh\necho "$*|$CLOUDFLARE_API_TOKEN|$GH_TOKEN|$WRANGLER_SEND_METRICS"\n');
    chmodSync(join(bin, 'npx'), 0o755);
    const { PATH: path, GH_TOKEN: gh } = process.env;
    Object.assign(process.env, { PATH: `${bin}${delimiter}${path}`, GH_TOKEN: 'github' });
    try {
      const done = wrangler({ CLOUDFLARE_API_TOKEN: 'cf' })(['d1', "a 'b' c"]);
      assert.equal(done.stdout.trim(), "--no-install wrangler d1 a 'b' c|cf||false");
    } finally {
      process.env.PATH = path;
      if (gh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = gh;
    }
  });

  test('a target is production or staging, and staging is not the live database', () => {
    assert.notEqual(databaseEntry('staging').database_name, databaseEntry('production').database_name);
    for (const target of ['dev', 'toString', undefined]) assert.throws(() => databaseEntry(target), Stop);
  });
});

describe('the version and the files of a release', () => {
  test('a version that is none, or that no release has', async () => {
    const d1 = fakeD1(base);
    for (const version of ['1.0.0', 'v1.0', 'v1.0.0; DROP TABLE Item', '', undefined]) {
      await stopped(plan(options(d1, version)), /written like/);
    }
    await stopped(plan(options(d1, 'v1.9.9')), /there is no release v1\.9\.9/);
  });

  test('a version lower in its first number than the one the database holds, or was loading', async () => {
    for (const state of ['loaded', 'loading']) {
      const d1 = fakeD1(base);
      d1.db.exec(
        `INSERT INTO DataRelease (version, state, dataSha256, rowsExpected, rowsFound) VALUES ('v2.0.0', '${state}', 'x', 1, 1)`,
      );
      await stopped(plan(options(d1, 'v1.0.0', { source: 'breaking' })), /lower first number than v2\.0\.0/);
    }
  });

  test('a file with one byte changed, an empty one and a missing one', () => {
    for (const name of ['release.sql', 'data.tar.gz', 'schema.sql', 'changes.md']) {
      const dir = mkdtempSync(join(tmp, 'bad-'));
      cpSync(releases.v1.dir, join(dir, 'v1.0.0'), { recursive: true });
      const file = join(dir, 'v1.0.0', name);
      const bytes = readFileSync(file);
      bytes[bytes.length - 2] ^= 1;
      writeFileSync(file, bytes);
      const read = () => readVersion(folderReleases(dir), 'v1.0.0');
      assert.throws(read, new RegExp(`${name.replace('.', '\\.')} is not the file its manifest names`));
      writeFileSync(file, '');
      assert.throws(read, /is missing or empty/);
      rmSync(file);
      assert.throws(read, /is missing or empty/);
    }
  });

  // A release whose files are changed and named in the manifest again.
  function forged(change) {
    const dir = mkdtempSync(join(tmp, 'forged-'));
    const version = join(dir, 'v1.0.0');
    cpSync(releases.v1.dir, version, { recursive: true });
    const sql = change(readFileSync(join(version, 'release.sql'), 'utf8'));
    const manifest = JSON.parse(readFileSync(join(version, 'manifest.json'), 'utf8'));
    writeFileSync(join(version, 'release.sql'), sql);
    manifest.files['release.sql'] = sha256(sql);
    writeFileSync(join(version, 'manifest.json'), JSON.stringify(manifest));
    return folderReleases(dir);
  }

  test('release.sql as downloaded goes through the guard again', async () => {
    const source = forged((sql) => `DELETE FROM Item;\n${sql}`);
    const d1 = fakeD1(base);
    d1.db.exec(items);
    await stopped(plan({ ...options(d1, 'v1.0.0'), source }), /the guard refuses v1\.0\.0/);
    assert.ok(!d1.calls.includes('load'));
  });

  test('release.sql that does not end with its marker', () => {
    const source = forged((sql) => `${sql}\nSELECT 1;\n`);
    assert.throws(() => readVersion(source, 'v1.0.0'), /does not end with its marker/);
  });
});

describe('a database that is not what a rollout can load', () => {
  const planned = (sql, more) => {
    const d1 = fakeD1(base);
    d1.db.exec(sql);
    return plan(options(d1, releases.next.version, more));
  };

  test('it has tables and no record of its migrations, or ran one that no release has', async () => {
    await stopped(planned('DROP TABLE d1_migrations'), /no record of the migrations/);
    await stopped(planned(`INSERT INTO d1_migrations (name) VALUES ('${MARKER}.sql')`), /ran 1 migration that none/);
  });

  test('its schema is not what the migrations make; names of your own are not said', async () => {
    await stopped(planned(`CREATE TABLE ${MARKER} (a)`), /1 table that no migration makes/);
    await stopped(planned(`ALTER TABLE Spell ADD COLUMN ${MARKER} TEXT`), /Spell has a column that no migration makes/);
    await stopped(
      planned(`CREATE TRIGGER ${MARKER} AFTER INSERT ON Spell BEGIN SELECT 1; END`),
      /1 trigger that no migration makes/,
    );
    await stopped(planned('DROP TABLE Poison'), /table Poison is missing/);
  });

  test('rows of another source stop it before the click, whatever is allowed, counted through every parent', async () => {
    const d1 = fakeD1(base);
    d1.db.exec(MY_MONSTER);
    d1.db.exec(`UPDATE Spell SET sourceID = ${own}, spellDescription = '${MARKER}' WHERE spellSlug = 'fireball'`);
    const result = await plan(
      options(d1, releases.next.version, { allowed: { drift: true, removed: 99, itemsExported: true } }),
    );
    oneStop(result, /are not from the SRD/);
    for (const table of ['Monster', 'MonsterAction', 'MonsterActionDamage']) {
      assert.match(result.stops[0], new RegExp(`${table}: [1-9]`));
    }
    // A row of yours with a key the release has is named, by the name the release gives it.
    assert.match(result.report, /would overwrite them[\s\S]*- Spell: .*[Ff]ireball/);
    assert.ok(result.named.some((n) => n.includes(MARKER)), 'named, for your own computer');
    assert.equal(result.chosen, undefined);
    const run = options(d1, releases.next.version);
    await stopped(apply(run), /the plan says no/);
    noMarker(run.said);
    assert.ok(!d1.calls.includes('load') && !d1.calls.includes('migrate'));
  });

  test('rows of yours that no release knows: counted, and removed only with their number approved', async () => {
    const d1 = fakeD1(base);
    d1.db.exec(MY_FEATURE);
    const version = releases.next.version;
    const first = await plan(options(d1, version));
    assert.equal(first.stops.length, 2, first.stops.join('\n'));
    assert.match(first.report, /would be removed[\s\S]*\| ClassFeature \| 1 \|/);
    noMarker(first.report);
    const drift = await plan(options(d1, version, { allowed: { drift: true } }));
    oneStop(drift, /1 row that no release knows would be removed \(ClassFeature: 1\)/);
    oneStop(await plan(options(d1, version, { allowed: { drift: true, removed: 2 } })), /accept_removed set to 1/);
    const without = await plan(options(d1, version, { allowed: { removed: 1 } }));
    assert.equal(without.stops.length, 2, 'the number without accept_drift is not enough');
    const run = options(d1, version, { allowed: { drift: true, removed: 1 } });
    await apply(run);
    noMarker(run.said);
    assert.equal(rows(d1.db, `SELECT count(*) AS n FROM ClassFeature WHERE featureSlug = '${MARKER}-trick'`)[0].n, 0);
  });

  test('a number of rows to remove when there are none', async () => {
    oneStop(await planned('SELECT 1', { allowed: { removed: 3 } }), /accept_removed is 3, but 0 rows/);
  });

  test('a value changed by hand needs accept_drift, and is not shown', async () => {
    const sql = `UPDATE Spell SET spellDescription = '${MARKER}' WHERE spellSlug = 'fireball'`;
    const result = await planned(sql);
    oneStop(result, /was changed by hand since v1\.0\.0/);
    assert.match(result.report, /\| Spell \| 0 \| 0 \| 1 \|/);
    assert.match(result.report, /a value no release has/);
    const allowed = await planned(sql, { allowed: { drift: true } });
    assert.deepEqual(allowed.stops, []);
    noMarker(allowed.report);
  });

  test('before the first rollout, every difference from the release needs accept_drift', async () => {
    const result = await planned(`DELETE FROM DataRelease; UPDATE Spell SET spellDescription = '${MARKER}' WHERE spellSlug = 'fireball'`);
    oneStop(result, /no release was rolled out into it/);
  });

  test('a load that fails in the copy', async () => {
    // Two names have changed places by hand: the load would give one of them to two rows.
    const result = await planned(
      `UPDATE Rarity SET rarityName = '${MARKER}' WHERE raritySlug = 'common';
       UPDATE Rarity SET rarityName = 'Common' WHERE raritySlug = 'uncommon'`,
      { allowed: { drift: true } },
    );
    oneStop(result, /A load of v1\.[\d.]+ into a copy of the database fails: .*\(UNIQUE\), in the table Rarity\./);
    assert.equal(result.chosen, undefined);
  });
});

describe('a load that did not finish', () => {
  for (const when of ['before', 'after']) {
    test(`the runner dies ${when} the load took effect: run again, and it ends right`, async () => {
      const d1 = fakeD1(base);
      d1.db.exec(items);
      const before = dump(d1.db, ITEM_TABLES);
      d1.hooks[when] = (kind) => {
        if (kind === 'load') throw new Died('the runner is gone');
      };
      const version = releases.next.version;
      await assert.rejects(apply(options(d1, version)), Died);
      assert.equal(marker(d1.db).state, when === 'before' ? 'loading' : 'loaded');
      delete d1.hooks[when];
      const waited = [];
      const run = options(d1, version, { wait: async (ms) => waited.push(ms) });
      await apply(run);
      assert.deepEqual(waited, when === 'before' ? [5 * 60 * 1000] : []);
      assert.deepEqual(marker(d1.db), { version, state: 'loaded' });
      assert.equal(dump(d1.db, ITEM_TABLES), before);
    });
  }

  const unfinished = `INSERT INTO DataRelease (version, state, dataSha256, rowsExpected) VALUES ('v1.0.0', 'loading', 'x', 1)`;

  test('loading is the newest row: the database is read twice, five minutes apart', async () => {
    const d1 = fakeD1(base);
    d1.db.exec(unfinished);
    const waited = [];
    const result = await plan(options(d1, 'v1.0.0', { wait: async (ms) => waited.push(ms) }));
    assert.deepEqual(waited, [300_000]);
    assert.deepEqual(result.stops, []);
    assert.match(result.report, /A load of v1\.0\.0 did not finish/);
  });

  test('something writes between the two reads: it stops', async () => {
    for (const sql of [
      `UPDATE Spell SET spellDescription = '${MARKER}' WHERE spellSlug = 'fireball'`,
      "UPDATE DataRelease SET state = 'loaded', rowsFound = rowsExpected WHERE state = 'loading'",
    ]) {
      const d1 = fakeD1(base);
      d1.db.exec(unfinished);
      const wait = async () => d1.db.exec(sql);
      await stopped(plan(options(d1, 'v1.0.0', { wait })), /something is still writing/);
    }
  });
});

describe('apply', () => {
  test('the database changed between the approval and the load: nothing is written', async () => {
    const d1 = fakeD1(base);
    const version = releases.next.version;
    const { digest } = await plan(options(d1, version, { allowed: { drift: true } }));
    d1.db.exec(`UPDATE Spell SET spellDescription = '${MARKER}' WHERE spellSlug = 'fireball'`);
    const count = markers(d1.db);
    const run = options(d1, version, { approved: digest, allowed: { drift: true } });
    await stopped(apply(run), /not the one that was approved/);
    assert.equal(markers(d1.db), count);
    assert.ok(!d1.calls.includes('load'));
    noMarker(run.said);
  });

  test('the same release written as loaded once more after the plan: that is another plan', async () => {
    const d1 = fakeD1(base);
    const version = releases.next.version;
    const { digest } = await plan(options(d1, version));
    d1.db.exec(
      'INSERT INTO DataRelease (version, state, dataSha256, rowsExpected, rowsFound) ' +
        'SELECT version, state, dataSha256, rowsExpected, rowsFound FROM DataRelease',
    );
    await stopped(apply(options(d1, version, { approved: digest })), /not the one that was approved/);
  });

  test('a release whose files changed after the plan: that is another plan', async () => {
    const d1 = fakeD1(base);
    const version = releases.next.version;
    const { digest } = await plan(options(d1, version));
    const dir = mkdtempSync(join(tmp, 'files-'));
    symlinkSync(releases.v1.dir, join(dir, 'v1.0.0'));
    cpSync(releases.next.dir, join(dir, version), { recursive: true });
    const manifest = JSON.parse(readFileSync(join(dir, version, 'manifest.json'), 'utf8'));
    writeFileSync(join(dir, version, 'changes.md'), 'another list');
    manifest.files['changes.md'] = sha256('another list');
    writeFileSync(join(dir, version, 'manifest.json'), JSON.stringify(manifest));
    const run = { ...options(d1, version, { approved: digest }), source: folderReleases(dir) };
    await stopped(apply(run), /not the one that was approved/);
    assert.ok(!d1.calls.includes('load'));
  });

  // The approval holds to the rows that go or are written over, as they are, and not only to how many there are.
  const spell = (text) => `UPDATE Spell SET spellDescription = '${MARKER} ${text}' WHERE spellSlug = 'fireball'`;
  const trick = `featureSlug = '${MARKER}-trick'`;
  const other = `DELETE FROM ClassFeature WHERE ${trick}; ${MY_FEATURE.replaceAll('-trick', '-other')}`;
  const again = `UPDATE ClassFeature SET featureDescription = '${MARKER} new' WHERE ${trick}`;
  const oneRow = { drift: true, removed: 1 };
  for (const [what, first, then, allowed] of [
    ['a row of yours swapped for another', MY_FEATURE, other, oneRow],
    ['a row of yours written again', MY_FEATURE, again, oneRow],
    ['a value changed by hand and then changed once more', spell('one'), spell('two'), { drift: true }],
  ]) {
    test(`${what} after the plan: nothing is written`, async () => {
      const d1 = fakeD1(base);
      d1.db.exec(first);
      const version = releases.next.version;
      const planned = await plan(options(d1, version, { allowed }));
      assert.deepEqual(planned.stops, []);
      d1.db.exec(then);
      const kept = dump(d1.db, ['ClassFeature', 'Spell', 'DataRelease']);
      const run = options(d1, version, { approved: planned.digest, allowed });
      await stopped(apply(run), /not the one that was approved/);
      assert.equal(dump(d1.db, ['ClassFeature', 'Spell', 'DataRelease']), kept);
      noMarker(run.said);
    });
  }

  test('the digest is the same with the same key only; without one, every run has its own', async () => {
    const d1 = fakeD1(base);
    d1.db.exec(MY_FEATURE);
    const digest = async (planKey) =>
      (await plan(options(d1, releases.next.version, { allowed: oneRow, planKey }))).digest;
    assert.equal(await digest(KEY), await digest(KEY));
    assert.notEqual(await digest(KEY), await digest(`${KEY}.`));
    assert.notEqual(await digest(undefined), await digest(undefined));
  });

  test('an answer that was cut off is noticed', () => {
    const db = { query: () => [[{ n: 2 }], [{ spellID: 1 }]] };
    assert.throws(
      () => readRows(db, ['Spell']),
      (err) => err instanceof Stop && /Reading Spell: not every row came back/.test(err.message),
    );
  });

  test('a migration that the database has not run goes through the guard', async () => {
    const d1 = fakeD1(base);
    const version = releases.itemColumn.version;
    await stopped(plan(options(d1, version, { source: 'itemColumn' })), /the guard refuses [\s\S]*0005_item\.sql/);
  });

  test('a row that no release names, changed by a migration, is counted in the plan', async () => {
    const d1 = fakeD1(base);
    d1.db.exec(MY_SOURCE);
    const result = await plan(options(d1, releases.renamed.version, { source: 'renamed' }));
    assert.match(result.report, /^- Source: 1 more row that changes and that no release names$/m);
    noMarker(result.report);
  });

  test('a long list of changes is cut, and says so', async () => {
    const d1 = fakeD1(base);
    for (const [table, column] of [
      ['Spell', 'spellDescription'],
      ['MonsterAction', 'actionDescription'],
      ['ClassFeature', 'featureDescription'],
      ['Equipment', 'equipmentDescription'],
    ]) {
      d1.db.exec(`UPDATE ${table} SET ${column} = '${'x '.repeat(500)}'`);
    }
    const result = await plan(options(d1, releases.next.version, { allowed: { drift: true } }));
    assert.match(result.report, /\(Cut here\./);
    assert.ok(result.report.length < 420_000, `${result.report.length}`);
  });

  test('the database cannot be read back after the load: it says that the load ran', async () => {
    const d1 = fakeD1(base);
    d1.hooks.after = (kind) => {
      if (kind !== 'load') return;
      d1.hooks.before = () => {
        throw new Error(`fetch failed ${MARKER}`);
      };
    };
    const run = options(d1, releases.next.version);
    await stopped(apply(run), /^the load ran, but the database could not be read back.*no connection to Cloudflare/);
    assert.ok(!run.said.some((s) => s.includes('is live')));
  });

  const failing = (kind, message) => {
    const d1 = fakeD1(base);
    d1.hooks.before = (k) => {
      if (k === kind) throw new Error(message);
    };
    return d1;
  };
  const words = `UNIQUE constraint failed: Item.itemName '${MARKER}'`;

  test('a migration fails: the load does not start', async () => {
    const d1 = failing('migrate', words);
    const count = markers(d1.db);
    const run = options(d1, releases.swap.version, { source: 'swap' });
    await stopped(apply(run), /A migration failed: two rows would have the same key \(UNIQUE\)\. The load did not start/);
    assert.equal(markers(d1.db), count);
    assert.ok(!d1.calls.includes('load'));
  });

  test('the load fails: only the kind of the error is said, and the next run ends right', async () => {
    const d1 = failing('load', words);
    const version = releases.next.version;
    const said = /The load failed: .*\(UNIQUE\)\. The database holds either the old or the new rows\. Start the rollout/;
    await stopped(apply(options(d1, version)), said);
    assert.deepEqual(marker(d1.db), { version, state: 'loading' });
    delete d1.hooks.before;
    await apply(options(d1, version));
    assert.deepEqual(marker(d1.db), { version, state: 'loaded' });
  });

  test('after the load the database is not the release: it says to roll out the one before', async () => {
    for (const sql of [
      `UPDATE Spell SET spellDescription = '${MARKER}' WHERE spellSlug = 'fireball'`,
      'UPDATE DataRelease SET dataSha256 = \'x\'',
    ]) {
      const d1 = fakeD1(base);
      d1.hooks.after = (kind, db) => kind === 'load' && db.exec(sql);
      const run = options(d1, releases.next.version);
      await stopped(apply(run), /the database differs from v1\.[\d.]+: .*Roll out v1\.0\.0, the version before\./);
      assert.ok(!run.said.some((s) => s.includes('is live')));
      noMarker(run.said);
    }
  });

  test('after the load a link points to something else, or nowhere, while the item rows count the same', async () => {
    for (const [sql, said] of [
      [
        "UPDATE Rarity SET raritySlug = raritySlug || '-x' WHERE rarityID = (SELECT rarityID FROM Item WHERE itemID = 2)",
        /0 tables with other counts, 0 links point nowhere, [1-9]\d* to something else \(the plan said 0\)/,
      ],
      [
        'PRAGMA foreign_keys = OFF; UPDATE Item SET rarityID = rarityID + 1000 WHERE itemID = 2; ' +
          'UPDATE Item SET rarityID = rarityID - 1000 WHERE itemID = 3; PRAGMA foreign_keys = ON',
        /0 tables with other counts, 2 links point nowhere, 0 to something else/,
      ],
    ]) {
      const d1 = fakeD1(base);
      d1.db.exec(items);
      d1.hooks.after = (kind, db) => kind === 'load' && db.exec(sql);
      await stopped(apply(options(d1, releases.next.version)), said);
    }
  });

  test('after the load the items are not as before', async () => {
    for (const sql of [
      'DELETE FROM ItemSpell',
      'UPDATE Item SET rarityID = NULL WHERE itemID = 2',
      'PRAGMA foreign_keys = OFF; UPDATE Item SET rarityID = 999 WHERE itemID = 2; PRAGMA foreign_keys = ON',
    ]) {
      const d1 = fakeD1(base);
      d1.db.exec(items);
      // The load is one transaction: what is done after it stands for what it could have done.
      d1.hooks.after = (kind, db) => kind === 'load' && db.exec(sql);
      const run = options(d1, releases.next.version);
      await stopped(apply(run), /the items are not as before/);
      assert.ok(run.said.includes('Items: not as before, see below.'), run.said.join('\n'));
    }
  });
});

describe('what the items point to', () => {
  const withItems = (sql = '') => {
    const d1 = fakeD1(base);
    d1.db.exec(items);
    d1.db.exec(sql);
    return d1;
  };

  test('a link would point to something else: no way past, unless a release was allowed to touch items', async () => {
    const d1 = withItems();
    const result = await plan(
      options(d1, releases.swap.version, { source: 'swap', allowed: { drift: true, itemsExported: true } }),
    );
    assert.ok(result.stops.some((s) => /links? of item rows would point to something else.*no way past/i.test(s)), result.report);
    assert.ok(!d1.calls.includes('load'));
  });

  test('allowed to touch items: it needs items_exported, and then says how many links differ', async () => {
    const d1 = withItems();
    const version = releases.swapTouches.version;
    const first = await plan(options(d1, version, { source: 'swapTouches' }));
    oneStop(first, new RegExp(`${version} was allowed to touch items\\. Export your items first`));
    const run = options(d1, version, { source: 'swapTouches', allowed: { itemsExported: true } });
    const count = /and (\d+) to something else/.exec(first.report)?.[1];
    assert.ok(Number(count) > 0, first.report);
    await apply(run);
    assert.ok(run.said.includes(`Items: ${count} links differ, as the plan said.`), run.said.join('\n'));
  });

  test('a release on the way that touches items asks for the export, forwards and back', async () => {
    const version = releases.touches.version;
    const d1 = withItems();
    oneStop(await plan(options(d1, version, { source: 'touches' })), /was allowed to touch items/);
    await apply(options(d1, version, { source: 'touches', allowed: { itemsExported: true } }));
    oneStop(await plan(options(d1, 'v1.0.0', { source: 'touches' })), /was allowed to touch items/);
    // Holding it already, and loading it again, goes over no release.
    assert.deepEqual((await plan(options(d1, version, { source: 'touches' }))).stops, []);
  });

  test('a link would point nowhere: no way past', async () => {
    // A category of your own in no release: a load takes it away, and an item is in it.
    const d1 = withItems(`INSERT INTO ItemCategory (categoryID, categoryName, categorySlug) VALUES (999, '${MARKER}', '${MARKER}');
      UPDATE Item SET categoryID = 999 WHERE itemID = 4;`);
    const result = await plan(
      options(d1, releases.next.version, { allowed: { drift: true, removed: 1, itemsExported: true } }),
    );
    oneStop(result, /1 link of item rows point to a row that would be gone\. There is no way past this/);
  });

  test('a row of yours is not hidden in a change of another row', () => {
    const row = (id, name) => ({ id, label: name, values: { name }, shown: { name } });
    const release = { tables: { T: { rows: [row('new', 'new')] } } };
    // As compare() may do it: a row that goes and one that comes, put together although their keys differ.
    const pair = { label: MARKER, rows: [row(MARKER, MARKER), row('new', 'new')], columns: [] };
    const { shown, own } = shownDiff({ tables: { T: { added: [], removed: [], changed: [pair] } } }, null, release);
    assert.equal(own.get('T')?.length, 1);
    assert.deepEqual(shown.tables.T.changed, []);
    noMarker(JSON.stringify(shown));
  });

  test('nothing of an item or of your own rows is ever said', async () => {
    const d1 = withItems(`${MY_ITEM} ${MY_FEATURE} ${MY_SOURCE}
      INSERT INTO ItemVariant (itemID, variantName, rarityID, sortOrder) VALUES (9100, '${MARKER} +1', 1, 1);
      UPDATE Spell SET spellDescription = '${MARKER}' WHERE spellSlug = 'fireball';`);
    const asked = [];
    d1.hooks.before = (kind, db, args) => kind === 'query' && asked.push(args[args.indexOf('--command') + 1]);
    const run = options(d1, releases.next.version, { allowed: { drift: true, removed: 1 } });
    await apply(run);
    noMarker(run.said);
    assert.match(run.said.join('\n'), /is live/);
    // Of the item tables, only numbers are asked for.
    const about = asked.flatMap((sql) => statements(`${sql};`)).filter((s) => /FROM "(Item(Variant|AttunementReq|Spell)?)"/.test(s));
    assert.ok(about.length);
    for (const s of about) assert.match(s, /^SELECT COUNT\(\*\) AS n(, COUNT\("\w+"\) AS c\d, SUM\("\w+"\) AS s\d)* FROM /);
    // With a monster of your own in the way, too.
    const other = withItems(`${MY_ITEM} ${MY_MONSTER}`);
    const stop = options(other, releases.next.version);
    await stopped(apply(stop), /the plan says no/);
    noMarker(stop.said);
  });

  test('what wrangler says of an error is never repeated', () => {
    for (const [text, kind] of [
      [`${MARKER} FOREIGN KEY constraint failed`, /FOREIGN KEY/],
      [`NOT NULL constraint failed: Item.${MARKER}`, /NOT NULL/],
      [`Authentication error [code: 10000] ${MARKER}`, /refuses the token/],
      [`fetch failed ${MARKER}`, /no connection/],
      [`near "${MARKER}": syntax error: SQLITE_ERROR`, /^SQLITE_ERROR$/],
      [`SQLITE_${MARKER}`, /not shown/],
      [`${MARKER}`, /not shown/],
    ]) {
      assert.match(kindOf(text), kind);
      noMarker(kindOf(text));
    }
  });
});

describe('the command line', () => {
  // A stand-in for npx and gh: nothing here can reach a real wrangler, whatever the command line lets through.
  function cli(args, env = {}, npx = 'exit 1', gh = 'exit 1') {
    const bin = mkdtempSync(join(tmp, 'bin-'));
    const called = join(bin, 'called');
    const program = (name, then) =>
      writeFileSync(join(bin, name), `#!/bin/sh\ntouch "${called}"\nenv > "${join(bin, `${name}.env`)}"\n${then}\n`);
    program('npx', npx);
    program('gh', gh);
    for (const name of ['npx', 'gh']) chmodSync(join(bin, name), 0o755);
    const clean = Object.fromEntries(
      Object.entries(process.env).filter(([n]) => !/^(CI$|GITHUB_|CLOUDFLARE_|GH_|PLAN_)/.test(n)),
    );
    const done = spawnSync(process.execPath, ['--no-warnings', join(root, 'tools/rollout.mjs'), ...args], {
      env: { ...clean, PATH: `${bin}${delimiter}${process.env.PATH}`, ...env },
      encoding: 'utf8',
    });
    const given = (name) => {
      const file = join(bin, `${name}.env`);
      return existsSync(file) ? readFileSync(file, 'utf8') : null; // null: not called
    };
    return { ...done, out: done.stdout + done.stderr, called: existsSync(called), given };
  }

  test('what it refuses, it refuses before it calls anything', () => {
    for (const [args, message, env] of [
      [['plan', 'v1.0.0', '--target', 'production'], /either --remote or --local/],
      [['plan', 'v1.0.0', '--target', 'production', '--remote', '--local', 'x'], /either --remote or --local/],
      [['plan', 'v1.0.0', '--target', 'production', '--remote', '--releases', 'x'], /goes with --local only/],
      [['plan', 'v1.0.0', '--target', 'production', '--remote', '--names'], /your own computer/, { CI: 'true' }],
      [['apply', 'v1.0.0', '--target', 'production', '--remote'], /only loaded by the rollout workflow/],
      [['apply', 'v1.0.0', '--target', 'production', '--remote', '--approved', 'x'], /only loaded by the rollout workflow/],
      [['apply', 'v1.0.0', '--target', 'production', '--remote'], /only loaded/, { GITHUB_ACTIONS: 'true' }],
      [['plan', 'latest', '--target', 'production', '--local', 'x'], /written like/],
      [['plan', 'v1.0.0', '--target', 'production', '--local', 'x', '--accept-drift', 'yes'], /true or false/],
      [['plan', 'v1.0.0', '--target', 'production', '--local', 'x', '--accept-removed=-1'], /is a number/],
      [['load', 'v1.0.0', '--target', 'production', '--local', 'x'], /use: plan/],
      [['plan', 'v1.0.0', '--target', 'dev', '--local', 'x'], /production or staging/],
      [['plan', 'v1.0.0', '--target', 'production', '--local', 'x'], /PLAN_KEY is missing/, { GITHUB_ACTIONS: 'true' }],
      [
        ['plan', 'v1.0.0', '--target', 'production', '--remote'],
        /PLAN_KEY is missing or shorter than 32/,
        { GITHUB_ACTIONS: 'true', PLAN_KEY: KEY.slice(1) },
      ],
    ]) {
      const run = cli(args, env);
      assert.equal(run.status, 1, run.out);
      assert.match(run.out, message);
      assert.equal(run.called, false, args.join(' '));
    }
  });

  test('no load without the approval and no plan without a reviewer: GitHub is asked before wrangler', () => {
    const env = { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1', PLAN_KEY: KEY };
    for (const [args, message] of [
      [['apply', 'v1.0.0', '--target', 'production', '--remote', '--approved', 'x'], /records no approval/],
      [['plan', 'v1.0.0', '--target', 'production', '--remote'], /does not ask for a reviewer/],
    ]) {
      const run = cli(args, env, 'exit 1', "echo '[]'");
      assert.equal(run.status, 1, run.out);
      assert.match(run.out, message);
      assert.equal(run.given('npx'), null, args.join(' '));
    }
  });

  test('the token of Cloudflare goes to wrangler only, and the key to no other program', () => {
    const env = { CLOUDFLARE_API_TOKEN: 'cf-token', PLAN_KEY: KEY };
    const local = ['plan', 'v1.0.0', '--target', 'production', '--local', 'x', '--releases', sets.main];
    const wrangled = cli(local, env).given('npx');
    assert.match(wrangled, /^CLOUDFLARE_API_TOKEN=cf-token$/m);
    assert.doesNotMatch(wrangled, /PLAN_KEY/);
    const asked = cli(['plan', 'v1.0.0', '--target', 'production', '--remote'], env).given('gh');
    assert.doesNotMatch(asked, /PLAN_KEY|CLOUDFLARE/);
  });

  test('a stop gives exit code 1 and no digest; an error nobody expected shows no text', () => {
    const args = ['plan', 'v1.0.0', '--target', 'production', '--local', 'x', '--releases', sets.main];
    const output = join(mkdtempSync(join(tmp, 'gh-')), 'output');
    writeFileSync(output, '');
    const answer = (json) => `echo '${json}'`;
    const stop = cli(
      args,
      { GITHUB_OUTPUT: output },
      answer('[{"success":true,"results":[{"type":"table","name":"Mine","sql":"CREATE TABLE Mine (a)"}]}]'),
    );
    assert.equal(stop.status, 1, stop.out);
    assert.match(stop.out, /^Stopped: the database has tables/m);
    const odd = cli(args, { GITHUB_OUTPUT: output }, answer(`[{"success":true,"results":[null, "${MARKER}"]}]`));
    assert.equal(odd.status, 1);
    assert.match(odd.out, /^Stopped: an unexpected error \(TypeError, tools\/rollout\.mjs line \d+\)\.$/m);
    noMarker(odd.out);
    assert.equal(readFileSync(output, 'utf8'), '');
  });
});

// gh as far as the rollout asks it; its answers are in the file that FAKE_GH names.
const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(process.env.FAKE_GH, 'utf8'));
const [a, b] = process.argv.slice(2);
if (state.fail) { process.stderr.write('HTTP 502'); process.exit(1); }
const say = (v) => process.stdout.write(JSON.stringify(v));
if (a === 'api') {
  if (b.includes('/environments/')) say(state.environment);
  else if (b.endsWith('/actions/runs/7/approvals')) say(state.approvals);
  else say({ immutable: state.immutable });
}
if (b === 'list') say(state.releases);
if (b === 'download') fs.cpSync(state.files, process.argv[process.argv.indexOf('--dir') + 1], { recursive: true });
`;

/** Puts that gh first on PATH. `say` sets its answers, `restore` takes it away again. */
function fakeGh() {
  const dir = mkdtempSync(join(tmp, 'gh-'));
  writeFileSync(join(dir, 'gh'), FAKE_GH);
  chmodSync(join(dir, 'gh'), 0o755);
  const file = join(dir, 'state.json');
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  process.env.FAKE_GH = file;
  return {
    say: (state) => writeFileSync(file, JSON.stringify(state)),
    restore() {
      process.env.PATH = path;
      delete process.env.FAKE_GH;
    },
  };
}

describe('the approval of a live database', () => {
  const rules = (...types) => ({ protection_rules: types.map((type) => ({ type })) });
  const RULE = rules('branch_policy', 'required_reviewers');
  const review = (name = 'production', state = 'approved') => [{ state, environments: [{ name }], user: { login: 'x' } }];
  const ACTIONS = { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1' };
  let gh;
  let saved;
  before(() => {
    saved = Object.keys(ACTIONS).map((name) => [name, process.env[name]]);
    gh = fakeGh();
  });
  beforeEach(() => Object.assign(process.env, ACTIONS));
  after(() => {
    gh.restore();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const live = (more) => {
    const d1 = fakeD1(base);
    return { d1, run: options(d1, releases.next.version, { remote: true, ...more }) };
  };
  // Not even read, so nothing is written: no migration, no row in DataRelease, no load.
  const refused = async (call, pattern) => {
    const { d1, run } = live();
    await stopped(call(run), pattern);
    assert.deepEqual(d1.calls, []);
  };

  test('approved for the environment of the target: it loads', async () => {
    for (const name of ['production', 'Production']) {
      gh.say({ environment: RULE, approvals: review(name) });
      const { d1, run } = live();
      await apply(run);
      assert.equal(marker(d1.db).version, releases.next.version);
    }
  });

  test('no approval, one of another environment, a no, or an answer that cannot be read: nothing is touched', async () => {
    for (const approvals of [
      [],
      review('staging'),
      review('live-read'),
      review('production', 'rejected'),
      [{ state: 'approved' }],
      { message: 'Not Found' },
      null,
    ]) {
      gh.say({ environment: RULE, approvals });
      await refused(apply, /records no approval of this run for the environment production\..*Save protection rules/);
    }
    gh.say({ fail: true });
    await refused(apply, /GitHub did not answer.*Nothing changed\..*Save protection rules/s);
  });

  test('a run that was started a second time', async () => {
    gh.say({ environment: RULE, approvals: review() });
    for (const attempt of ['2', '']) {
      process.env.GITHUB_RUN_ATTEMPT = attempt;
      await refused(apply, /started a second time.*Start a new run\./);
    }
  });

  test('plan stops when the environment asks for no reviewer', async () => {
    for (const environment of [rules('branch_policy', 'wait_timer'), rules(), {}, null]) {
      gh.say({ environment });
      await refused(plan, /environment production does not ask for a reviewer.*Save protection rules/);
    }
    gh.say({ fail: true });
    await refused(plan, /GitHub did not answer.*Save protection rules/s);
  });
});

describe('the rollout workflow', () => {
  // Read as text, without its comments: what must not get lost in it is a handful of lines.
  const yml = () =>
    readFileSync(join(root, '.github/workflows/rollout.yml'), 'utf8').replace(/^ *#.*\n/gm, '').replace(/ +#.*$/gm, '');
  const permissions = (text) =>
    [...text.matchAll(/^( *)permissions:.*\n((?:\1  .*\n)*)/gm)].map((found) => found[2].trim().split(/\n */));

  test('both jobs keep their environment and read only, and secrets are given to the one step that asks', () => {
    const [top, jobs] = yml().split(/^jobs:\n/m);
    const [, planJob, applyJob] = jobs.split(/^  (?:plan|apply):\n/m);
    assert.match(planJob, /^    environment: live-read$/m);
    assert.match(applyJob, /^    environment:\n      name: \$\{\{ inputs\.target \}\}$/m);
    assert.deepEqual(permissions(top), [['contents: read']]);
    for (const job of [planJob, applyJob]) {
      assert.deepEqual(permissions(job), [['contents: read', 'actions: read']]);
    }
    assert.doesNotMatch(top, /secrets|^env:/m);
    // The env of a step, ten spaces in: so the token that edits comes with the environment of apply, and nowhere else.
    for (const job of [planJob, applyJob]) {
      assert.deepEqual(
        job.match(/^.*secrets.*$/gm),
        ['PLAN_KEY', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'].map(
          (name) => `          ${name}: \${{ secrets.${name} }}`,
        ),
      );
    }
  });
});

describe('the releases on GitHub', () => {
  let repo;
  let gh;
  let commits;
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const state = (more) =>
    gh.say({
      immutable: true,
      files: releases.v1.dir,
      releases: [
        { tagName: 'v1.0.0', isDraft: false, isPrerelease: false },
        { tagName: 'v1.1.0', isDraft: true, isPrerelease: false },
        { tagName: 'v1.2.0', isDraft: false, isPrerelease: true },
      ],
      ...more,
    });
  const source = () => githubReleases(mkdtempSync(join(tmp, 'dl-')), { repo, main: 'main' });

  before(() => {
    const dir = mkdtempSync(join(tmp, 'git-'));
    repo = join(dir, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    const commit = (message) => {
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    };
    const main = commit('one');
    git('checkout', '-q', '-b', 'side');
    commits = { main, side: commit('two') };
    gh = fakeGh();
  });
  after(() => gh.restore());

  // The release of the repository as made above, its manifest naming `commit`.
  const files = (commit) => {
    const dir = mkdtempSync(join(tmp, 'gh-files-'));
    cpSync(releases.v1.dir, dir, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, commit }));
    return dir;
  };

  test('an immutable release whose tag is on main, made from that commit', () => {
    git('tag', '-f', 'v1.0.0', commits.main);
    state({ files: files(commits.main) });
    assert.equal(readVersion(source(), 'v1.0.0').manifest.commit, commits.main);
    assert.deepEqual(source().versions(), ['v1.0.0']);
    for (const version of ['v1.1.0', 'v1.2.0']) {
      assert.throws(() => readVersion(source(), version), /there is no release/, 'a draft or a prerelease');
    }
    state({ files: files('c0ffee') });
    assert.throws(() => readVersion(source(), 'v1.0.0'), /names another commit than the tag/);
  });

  test('a release that can be changed, a tag that is not on main or not there, GitHub that does not answer', () => {
    git('tag', '-f', 'v1.0.0', commits.main);
    state({ immutable: false });
    assert.throws(() => source().fetch('v1.0.0'), /is not immutable/);
    state({ immutable: undefined });
    assert.throws(() => source().fetch('v1.0.0'), /is not immutable/);
    git('tag', '-f', 'v1.0.0', commits.side);
    state();
    assert.throws(() => source().fetch('v1.0.0'), /not reachable from main/);
    git('tag', '-d', 'v1.0.0');
    assert.throws(() => source().fetch('v1.0.0'), /is not in this checkout/);
    state({ fail: true });
    assert.throws(() => source().fetch('v1.0.0'), (err) => err instanceof Stop && /GitHub did not answer/.test(err.message));
  });
});

// The whole way with the installed wrangler and a local D1. It is the only test that needs it.
const installed = existsSync(join(root, 'node_modules/.bin/wrangler'));
const skip = !installed && !process.env.CI && 'wrangler is not installed (npm ci --ignore-scripts): no run on a local D1';

test('a local D1: empty, v1.0.0, the next one, back again, and the items untouched', { skip, timeout: 600_000 }, () => {
  assert.ok(installed, 'wrangler is not installed, and in CI this test must run');
  const dir = mkdtempSync(join(tmp, 'local-'));
  const state = join(dir, 'state');
  const summary = join(dir, 'summary.md');
  const said = [];
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([n]) => !/^(GITHUB_|CLOUDFLARE_)/.test(n))),
    GITHUB_STEP_SUMMARY: summary,
    PLAN_KEY: KEY, // plan and apply --approved give the same digest only with the same key
    WRANGLER_SEND_METRICS: 'false',
  };
  const rollout = (command, version, ...more) => {
    const { status = 0 } = typeof more.at(-1) === 'object' ? more.pop() : {};
    const args = ['--no-warnings', join(root, 'tools/rollout.mjs'), command, version, '--target', 'production'];
    args.push('--local', state, '--releases', sets.main, ...more);
    const done = spawnSync(process.execPath, args, { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    said.push(done.stdout, done.stderr);
    assert.equal(done.status, status, `${done.stdout.slice(0, 3000)}\n${done.stderr}`);
    return done.stdout;
  };
  const d1 = (...args) => {
    const done = spawnSync(
      'npx',
      ['--no-install', 'wrangler', 'd1', 'execute', 'dnd-db', '--local', '--persist-to', state, '--json', ...args],
      { cwd: root, env: { ...env, CLOUDFLARE_CF_FETCH_ENABLED: 'false' }, encoding: 'utf8' },
    );
    assert.equal(done.status, 0, done.stderr);
    return done.stdout;
  };
  const itemRows = () =>
    JSON.parse(d1('--command', ITEM_TABLES.map((t) => `SELECT * FROM "${t}"`).join('; '))).map((r) => r.results);

  assert.match(rollout('apply', 'v1.0.0'), /\*\*v1\.0\.0 is live\.\*\*/);
  const mine = join(dir, 'items.sql');
  writeFileSync(mine, `${items}\n${MY_ITEM}\n`);
  d1('--file', mine, '--yes');
  const before = itemRows();
  assert.ok(before[0].length >= 10);
  said.length = 0;

  const next = releases.next.version;
  // A plan that stops ends with an error and hands on no digest, so the job that loads does not start.
  const output = join(dir, 'output');
  writeFileSync(output, '');
  env.GITHUB_OUTPUT = output;
  assert.match(rollout('plan', next, '--accept-removed', '3', { status: 1 }), /Stopped\. Nothing changed\./);
  assert.equal(readFileSync(output, 'utf8'), '');
  delete env.GITHUB_OUTPUT;
  const digest = /Digest of this plan: ([0-9a-f]{64})/.exec(rollout('plan', next))[1];
  assert.match(rollout('apply', next, '--approved', digest), /Items: same\./);
  assert.deepEqual(itemRows(), before);
  assert.match(rollout('apply', 'v1.0.0'), /\*\*v1\.0\.0 is live\.\*\*/);
  assert.match(rollout('verify', 'v1.0.0'), /is the same as/);
  assert.deepEqual(itemRows(), before);
  noMarker(said, readFileSync(summary, 'utf8'));
});
