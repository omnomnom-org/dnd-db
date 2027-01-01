// Compares two states of the data, table by table and row by row: which rows were added or removed, which values changed, and
// which links were lost. From that comes the number of the next release.
//
//   node tools/compare.mjs <from> <to> [--breaking] [--from-version v1.2.3]
//
// <from> and <to> are each a SQLite database file, or the folder of a release (release.sql and data.tar.gz). Prints the list
// as changes.md would have it. Only the tables a release owns (keys.json) are read: never an item.
//
// Rows are compared in their natural form: without the numeric id the database gave them, and with every foreign key replaced
// by the natural key of the row it points to, so that two databases with other ids compare as equal.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { unpack } from './tar.mjs';

export const readKeys = (file = new URL('keys.json', import.meta.url)) =>
  JSON.parse(readFileSync(file, 'utf8'));

export const sqlNames = (files, dir) =>
  [...files.keys()].filter((name) => name.startsWith(`${dir}/`)).sort();

/** Runs `sql` as one transaction, as D1 runs a file. */
export function load(db, sql) {
  db.exec('BEGIN');
  try {
    db.exec(sql);
    db.exec('COMMIT');
  } catch (err) {
    // A failed statement can have ended the transaction itself.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

/** An empty database with these migrations, as [name, sql] in order. */
export function migrated(migrations) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const [name, sql] of migrations) {
    try {
      db.exec(sql);
    } catch (err) {
      throw new Error(`${name}: ${err.message}`);
    }
  }
  return db;
}

/** The folder of a release: its migrations and its release.sql. */
export function readRelease(dir) {
  const files = unpack(readFileSync(join(dir, 'data.tar.gz')));
  const migrations = sqlNames(files, 'migrations').map((n) => [n, files.get(n).toString('utf8')]);
  return { files, migrations, sql: readFileSync(join(dir, 'release.sql'), 'utf8') };
}

/** A database of a side: a release folder, loaded, or a database file, opened for reading. */
export function openSide(path) {
  if (!existsSync(path)) throw new Error(`${path}: no such file or folder`);
  if (!statSync(path).isDirectory()) return new DatabaseSync(path, { readOnly: true });
  const release = readRelease(path);
  const db = migrated(release.migrations);
  load(db, release.sql);
  return db;
}

// ---------------------------------------------------------------------------
// Natural form

const NAME_COLUMN = /Name$|^(?:ruleTerm|bandLabel|crLabel)$/;

// The words of a CREATE statement, each as [what is compared, what a person reads]. Comments and spacing are left out, the
// case of a bare word counts for nothing, and a name says the same with and without quotes around it.
function words(sql, names) {
  const parts = sql.matchAll(
    /(\s+|--[^\n]*|\/\*[\s\S]*?\*\/)|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[\w$\u0080-\uffff]+|<>|<=|>=|==|!=|\|\||<<|>>|->>|->|./g,
  );
  const found = [];
  let space = false;
  for (const [text, gap] of parts) {
    if (gap) {
      space = true;
      continue;
    }
    const inner = /^["`[]/.test(text) ? text.slice(1, -1).toLowerCase() : null;
    let same = text.toLowerCase();
    if (inner !== null) same = names.has(inner) ? inner : text;
    else if (text.startsWith("'")) same = text;
    found.push([same, text, space && found.length > 0]);
    space = false;
  }
  return found;
}

const definition = (list) => ({
  same: list.map(([same]) => same).join(' '),
  shown: list.map(([, text, space], i) => `${space && i ? ' ' : ''}${text}`).join(''),
});

// The rules of a table as its CREATE statement has them: one definition for each column, one for each rule of the table
// as a whole, and what follows the closing bracket.
function tableRules(sql, names) {
  const list = words(sql, names);
  const open = list.findIndex(([same]) => same === '(');
  const parts = [[]];
  let depth = 1;
  let end = open + 1;
  for (; end < list.length; end++) {
    const [same] = list[end];
    if (same === '(') depth++;
    if (same === ')' && --depth === 0) break;
    if (same === ',' && depth === 1) parts.push([]);
    else parts.at(-1).push(list[end]);
  }
  const ofTable = (part) => /^(?:constraint|primary|unique|check|foreign)$/i.test(part[0][1]);
  return {
    columns: new Map(
      parts
        .filter((p) => !ofTable(p))
        .map((p) => [p[0][0], { name: p[0][1].replace(/^["`[]|["`\]]$/g, ''), ...definition(p) }]),
    ),
    constraints: parts.filter(ofTable).map(definition),
    options: definition(list.slice(end + 1)),
  };
}

// What the two CREATE statements of a table rule differently: [{ what, before, after }], null for nothing.
function rulesChanged(name, a, b) {
  const found = [];
  for (const [column, now] of b.columns) {
    const was = a.columns.get(column);
    if (was && was.same !== now.same) found.push({ what: `${name}.${now.name}`, before: was.shown, after: now.shown });
  }
  // The rules of the whole table have no order.
  const only = (from, not) => {
    const left = not.map((d) => d.same);
    const rest = from.filter((d) => {
      const at = left.indexOf(d.same);
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
    return rest.map((d) => d.shown).join(', ') || null;
  };
  const before = only(a.constraints, b.constraints);
  const after = only(b.constraints, a.constraints);
  if (before || after) found.push({ what: `${name}, the table as a whole`, before, after });
  if (a.options.same !== b.options.same) {
    found.push({ what: `${name}, the table options`, before: a.options.shown || null, after: b.options.shown || null });
  }
  return found;
}

/**
 * Every table of `db` that keys.json gives to a release, with its columns, and its rows in their natural form:
 * { id, values, shown, label } where `values` is what is compared and `shown` what a person reads.
 * A table keys.json does not know stops the comparison, unless `old` allows it (a table that has since been dropped).
 */
export function snapshot(db, keys, { old = false } = {}) {
  const known = new Set([...Object.keys(keys.release), ...keys.live, ...keys.unowned, ...keys.marker]);
  const objects = db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite~_%' ESCAPE '~' AND name NOT LIKE 'd1~_%' ESCAPE '~' AND name NOT LIKE '~_cf~_%' ESCAPE '~'`,
    )
    .all();
  const meta = {};
  // The names of tables and columns, to tell a quoted name from a text in double quotes.
  const names = new Set();
  for (const { type, name } of objects) {
    names.add(name.toLowerCase());
    if (type !== 'table' && type !== 'view') continue;
    for (const c of db.prepare(`PRAGMA table_info("${name}")`).all()) names.add(c.name.toLowerCase());
  }
  for (const { type, name, sql } of objects) {
    if (type !== 'table' && type !== 'view') continue;
    const isKnown = known.has(name);
    if (type === 'table' && !isKnown && !old) throw new Error(`table ${name} is not in tools/keys.json`);
    const columns = db.prepare(`PRAGMA table_info("${name}")`).all();
    const fks = new Map(
      db
        .prepare(`PRAGMA foreign_key_list("${name}")`)
        .all()
        .map((f) => [f.from, f]),
    );
    const ignored = keys.live.includes(name) || keys.unowned.includes(name) || keys.marker.includes(name);
    const data = type === 'table' && !ignored;
    let key = keys.release[name] ?? [];
    // The id the database gave: a single whole-number primary key that is neither a link nor part of the natural key.
    const pk = columns.filter((c) => c.pk);
    const surrogate =
      pk.length === 1 && /^int/i.test(pk[0].type) && !fks.has(pk[0].name) && !key.includes(pk[0].name)
        ? pk[0].name
        : null;
    if (!key.length || !key.every((k) => columns.some((c) => c.name === k))) {
      key = columns.map((c) => c.name).filter((c) => c !== surrogate);
    }
    meta[name] = { type, sql, data, columns, fks, key, surrogate, rows: null, by: new Map() };
  }

  const rowsOf = (t) => (meta[t].rows ??= db.prepare(`SELECT * FROM "${t}"`).all());
  // The row of `table` that a foreign key points to, if this is a table whose rows have a natural key.
  const parent = (fk, value) => {
    const target = meta[fk.table];
    if (!target?.data || value === null) return null;
    const column = fk.to ?? target.columns.find((c) => c.pk).name;
    if (!target.by.has(column)) {
      target.by.set(column, new Map(rowsOf(fk.table).map((r) => [r[column], r])));
    }
    return target.by.get(column).get(value) ?? null;
  };
  const value = (t, row, column) => {
    const fk = meta[t].fks.get(column);
    if (!fk) return row[column];
    const p = parent(fk, row[column]);
    return p ? natural(fk.table, p) : row[column];
  };
  const keyCache = new Map();
  const natural = (t, row) => {
    let k = keyCache.get(row);
    if (k === undefined) keyCache.set(row, (k = meta[t].key.map((c) => value(t, row, c))));
    return k;
  };
  const nameColumn = (t) => meta[t].columns.find((c) => NAME_COLUMN.test(c.name))?.name;
  const labelCache = new Map();
  const label = (t, row) => {
    let text = labelCache.get(row);
    if (text !== undefined) return text;
    const name = nameColumn(t);
    let named = false;
    const parts = meta[t].key.map((c) => {
      if (meta[t].fks.has(c)) return shown(t, row, c);
      if (name && (c === name || c.endsWith('Slug'))) {
        named = true;
        return row[name];
      }
      return typeof row[c] === 'number' ? `${c} ${row[c]}` : (row[c] ?? '-');
    });
    text = parts.join(', ');
    if (name && !named && row[name] !== null) text += ` (${row[name]})`;
    labelCache.set(row, text);
    return text;
  };
  const shown = (t, row, column) => {
    const fk = meta[t].fks.get(column);
    if (!fk) return row[column];
    const p = parent(fk, row[column]);
    return p ? label(fk.table, p) : row[column];
  };

  const tables = {};
  const schema = {};
  for (const [name, m] of Object.entries(meta)) {
    // The columns of every table count, also of those whose rows are not a release's: the migrations carry them.
    schema[name] = {
      type: m.type,
      columns: Object.fromEntries(
        m.columns.map((c) => [c.name, `${c.type}${c.notnull ? ' NOT NULL' : ''}${c.pk ? ' PRIMARY KEY' : ''}`]),
      ),
      rules: m.type === 'table' ? tableRules(m.sql, names) : null,
    };
    if (!m.data) continue;
    const columns = m.columns.map((c) => c.name).filter((c) => c !== m.surrogate);
    tables[name] = {
      key: m.key,
      links: new Set(columns.filter((c) => m.fks.has(c))),
      rows: rowsOf(name).map((row) => ({
        id: JSON.stringify(natural(name, row)),
        label: label(name, row),
        values: Object.fromEntries(columns.map((c) => [c, JSON.stringify(value(name, row, c))])),
        shown: Object.fromEntries(columns.map((c) => [c, shown(name, row, c)])),
      })),
    };
  }
  const other = Object.fromEntries(
    objects
      .filter((o) => o.type !== 'table' && o.sql)
      .map((o) => [`${o.type} ${o.name}`, { type: o.type, ...definition(words(o.sql, names)) }]),
  );
  return { tables, schema, other };
}

// ---------------------------------------------------------------------------
// Comparison

const group = (rows) => {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.id)) groups.set(row.id, []);
    groups.get(row.id).push(row);
  }
  return groups;
};

function diffRows(before, after, columns, links) {
  const same = (a, b) => columns.every((c) => a.values[c] === b.values[c]);
  const removed = [];
  const added = [];
  const pairs = [];
  const A = group(before);
  const B = group(after);
  for (const id of new Set([...A.keys(), ...B.keys()])) {
    const left = [...(A.get(id) ?? [])];
    const right = [...(B.get(id) ?? [])];
    // Some tables have no unique key: rows that are equal are taken out first.
    for (let i = left.length - 1; i >= 0; i--) {
      const j = right.findIndex((r) => same(left[i], r));
      if (j >= 0) {
        left.splice(i, 1);
        right.splice(j, 1);
      }
    }
    while (left.length && right.length) pairs.push([left.shift(), right.shift()]);
    removed.push(...left);
    added.push(...right);
  }
  // A link that is part of the key and got lost looks like one row gone and another one come.
  for (let i = removed.length - 1; i >= 0; i--) {
    const old = removed[i];
    const j = added.findIndex((row) =>
      columns.every(
        (c) => row.values[c] === old.values[c] || (links.has(c) && row.values[c] === 'null'),
      ),
    );
    if (j >= 0) pairs.push([removed.splice(i, 1)[0], added.splice(j, 1)[0]]);
  }
  const changed = pairs.map(([a, b]) => ({
    label: a.label,
    rows: [a, b], // the row as it was and as it is; the rollout looks up in the releases what it may show of them
    columns: columns
      .filter((c) => a.values[c] !== b.values[c])
      .map((c) => ({
        name: c,
        link: links.has(c),
        before: a.shown[c],
        after: b.shown[c],
        lost: links.has(c) && a.values[c] !== 'null' && b.values[c] === 'null',
      })),
  }));
  const byLabel = (a, b) => a.label.localeCompare(b.label, 'en');
  return { added: added.sort(byLabel), removed: removed.sort(byLabel), changed: changed.sort(byLabel) };
}

/** The difference between two snapshots. */
export function compare(from, to) {
  const diff = {
    tablesAdded: [],
    tablesRemoved: [],
    columnsAdded: [],
    columnsRemoved: [],
    columnsChanged: [],
    rulesChanged: [],
    otherChanged: [],
    tables: {},
    lost: [],
  };
  const names = [...new Set([...Object.keys(from.schema), ...Object.keys(to.schema)])].sort();
  for (const name of names) {
    const a = from.schema[name];
    const b = to.schema[name];
    if (!a) diff.tablesAdded.push(name);
    else if (!b) diff.tablesRemoved.push(name);
    else {
      for (const c of Object.keys(b.columns)) {
        if (!(c in a.columns)) {
          const rows = to.tables[name]?.rows;
          const filled = rows?.filter((r) => r.values[c] !== undefined && r.values[c] !== 'null').length;
          diff.columnsAdded.push({ table: name, column: c, filled, rows: rows?.length });
        } else if (a.columns[c] !== b.columns[c]) {
          diff.columnsChanged.push({ table: name, column: c, before: a.columns[c], after: b.columns[c] });
        }
      }
      for (const c of Object.keys(a.columns)) {
        if (!(c in b.columns)) diff.columnsRemoved.push({ table: name, column: c });
      }
      if (a.rules && b.rules) diff.rulesChanged.push(...rulesChanged(name, a.rules, b.rules));
    }
    const left = from.tables[name];
    const right = to.tables[name];
    if (!left && !right) continue;
    const columnsOf = (side) => Object.keys(side.rows[0]?.values ?? {});
    let result;
    if (left && right) {
      const columns = Object.keys(b.columns).filter(
        (c) => c in a.columns && (columnsOf(left).includes(c) || columnsOf(right).includes(c)),
      );
      result = diffRows(left.rows, right.rows, columns, right.links);
    } else {
      result = { added: right?.rows ?? [], removed: left?.rows ?? [], changed: [] };
    }
    if (result.added.length || result.removed.length || result.changed.length) {
      diff.tables[name] = result;
      for (const row of result.changed) {
        for (const c of row.columns.filter((c) => c.lost)) {
          diff.lost.push({ table: name, label: row.label, column: c.name, before: c.before });
        }
      }
    }
  }
  for (const name of [...new Set([...Object.keys(from.other), ...Object.keys(to.other)])].sort()) {
    const a = from.other[name];
    const b = to.other[name];
    if (a?.same === b?.same) continue;
    // A changed index rules something else, and so does a unique one that comes or goes. Any other index only finds rows.
    const unique = (a ?? b).same.startsWith('create unique index');
    if ((a ?? b).type === 'index' && ((a && b) || unique)) {
      diff.rulesChanged.push({ what: name, before: a?.shown ?? null, after: b?.shown ?? null });
    } else diff.otherChanged.push(name);
  }
  return diff;
}

/** Compares two database connections. */
export const compareDatabases = (from, to, keys = readKeys()) =>
  compare(snapshot(from, keys, { old: true }), snapshot(to, keys));

// ---------------------------------------------------------------------------
// The number of a release

const LEVELS = ['patch', 'minor', 'major'];

/** What the difference asks for, or null when no row and no table differs. */
export function levelOf(diff, { breaking = false } = {}) {
  if (breaking || diff.tablesRemoved.length || diff.columnsRemoved.length || diff.columnsChanged.length) {
    return 'major';
  }
  const rows = Object.values(diff.tables);
  const more = rows.some((t) => t.added.length || t.removed.length);
  if (diff.tablesAdded.length || diff.columnsAdded.length || diff.rulesChanged.length || more) return 'minor';
  return rows.length || diff.otherChanged.length ? 'patch' : null;
}

export const VERSION = /^v(\d+)\.(\d+)\.(\d+)$/;

export function nextVersion(previous, level) {
  const match = VERSION.exec(previous);
  if (!match || !LEVELS.includes(level)) throw new Error(`no next version for ${previous}, ${level}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (level === 'major') return `v${major + 1}.0.0`;
  if (level === 'minor') return `v${major}.${minor + 1}.0`;
  return `v${major}.${minor}.${patch + 1}`;
}

// ---------------------------------------------------------------------------
// The list a person reads

const SHORT = 120; // a value up to this long is shown whole
const LONG = 400; // one side of a changed place, at most
const CONTEXT = 5; // words before and after a changed place
const PLACES = 6; // changed places shown of one text
const ROWS = 500; // rows of one kind shown of one table

const cut = (s, max) =>
  s.length <= max ? s : `${s.slice(0, Math.ceil(max / 2))} […] ${s.slice(s.length - Math.floor(max / 2))}`;

// A value as Markdown that shows it as it is: nothing in it is read as formatting.
function code(value) {
  if (value === null || value === undefined) return '(empty)';
  const text = String(value).replace(/\r?\n/g, ' ⏎ ');
  if (text === '') return '(empty text)';
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = longest ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

// The name of a row stands as it is while Markdown can read nothing into it (no tag, mention, link or emphasis); any
// other is shown as a value is.
const PLAIN = /^[\p{L}\p{M}\p{N}\p{Pd}\p{Pi}\p{Pf} ,.'"()+:;?!%=/]*$/u;
const title = (label) => (PLAIN.test(label) && !/:\/\/|www\./i.test(label) ? label : code(label));

// The places where two texts differ, word by word (longest common subsequence).
function places(before, after) {
  const words = (s) => s.match(/\s*\S+|\s+/g) ?? [];
  const a = words(before);
  const b = words(after);
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const found = [];
  let open = null;
  let equal = 0;
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
      // Places a few words apart are shown as one.
      if (open && ++equal > CONTEXT) open = null;
      continue;
    }
    if (!open) found.push((open = { a0: i, a1: i, b0: j, b1: j }));
    equal = 0;
    if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) i++;
    else j++;
    open.a1 = i;
    open.b1 = j;
  }
  const show = (list, from, to) => {
    const head = list.slice(Math.max(0, from - CONTEXT), from).join('');
    const tail = list.slice(to, to + CONTEXT).join('');
    const middle = cut(list.slice(from, to).join(''), LONG);
    const text = `${head}${middle}${tail}`.trim();
    return `${from > CONTEXT ? '…' : ''}${text}${to + CONTEXT < list.length ? '…' : ''}`;
  };
  return found.map((p) => [show(a, p.a0, p.a1), show(b, p.b0, p.b1)]);
}

const columnName = (c) => (c.link ? c.name.replace(/ID$/, '') : c.name);

// A rule that changed, as it was and as it is; of a long definition only the places that differ.
function ruleLines({ what, before, after }) {
  const long = before !== null && after !== null && Math.max(before.length, after.length) > LONG;
  const side = (v) => (v === null ? '(none)' : code(cut(v, LONG)));
  const pairs = long ? places(before, after).slice(0, PLACES) : [[before, after]];
  return [`- rules of ${what}:`, ...pairs.flatMap(([was, now]) => [`  - was ${side(was)}`, `    now ${side(now)}`])];
}

function changeLines(column) {
  const { before, after } = column;
  const name = columnName(column);
  const long = [before, after].some((v) => typeof v === 'string' && v.length > SHORT);
  if (!long || typeof before !== 'string' || typeof after !== 'string') {
    const side = (v) => code(typeof v === 'string' ? cut(v, LONG) : v);
    return [`- ${name}: ${side(before)} → ${side(after)}`];
  }
  const all = places(before, after);
  const lines = [`- ${name} (long text, only what changed):`];
  for (const [was, now] of all.slice(0, PLACES)) {
    lines.push(`  - was ${code(was)}`, `    now ${code(now)}`);
  }
  if (all.length > PLACES) lines.push(`  - and ${all.length - PLACES} more places in this text`);
  return lines;
}

const rowLine = (table, row) => {
  const values = Object.entries(row.shown)
    .filter(([c, v]) => v !== null && !table.key.includes(c))
    .map(([c, v]) => `${table.links.has(c) ? c.replace(/ID$/, '') : c}: ${code(typeof v === 'string' ? cut(v, SHORT) : v)}`);
  return `- ${title(row.label)}${values.length ? ` — ${values.join(', ')}` : ''}`;
};

const limited = (rows, render) => {
  const lines = rows.slice(0, ROWS).flatMap(render);
  if (rows.length > ROWS) lines.push('', `… and ${rows.length - ROWS} more, not shown.`);
  return lines;
};

export function totals(diff) {
  const t = Object.values(diff.tables);
  const sum = (f) => t.reduce((n, x) => n + f(x), 0);
  return {
    added: sum((x) => x.added.length),
    removed: sum((x) => x.removed.length),
    changed: sum((x) => x.changed.length),
    values: sum((x) => x.changed.reduce((n, r) => n + r.columns.length, 0)),
  };
}

const many = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** The difference as Markdown. `to` is the newer snapshot, for the columns that are a row's key. */
export function render(diff, to, from) {
  const n = totals(diff);
  const out = [
    `**${many(n.changed, 'row')} changed (${many(n.values, 'value')}), ${n.added} added, ${n.removed} removed.**`,
    '',
  ];
  if (diff.lost.length) {
    out.push('## Links that were lost', '', 'These rows pointed to another row before and now point to nothing.', '');
    out.push(
      ...limited(diff.lost, (l) => [
        `- ${l.table}, ${title(l.label)}: ${l.column.replace(/ID$/, '')} was ${code(l.before)}`,
      ]),
      '',
    );
  }
  const schema = [
    ...diff.tablesAdded.map((t) => `- new table: ${t}`),
    ...diff.tablesRemoved.map((t) => `- table removed: ${t}`),
    ...diff.columnsAdded.map(
      (c) => `- new column: ${c.table}.${c.column}${c.rows === undefined ? '' : `, filled in ${c.filled} of ${c.rows} rows`}`,
    ),
    ...diff.columnsRemoved.map((c) => `- column removed: ${c.table}.${c.column}`),
    ...diff.columnsChanged.map((c) => `- column changed: ${c.table}.${c.column}, ${code(c.before)} → ${code(c.after)}`),
    ...diff.rulesChanged.flatMap(ruleLines),
    ...diff.otherChanged.map((o) => `- added, removed or changed: ${o}`),
  ];
  if (schema.length) out.push('## Tables and columns', '', ...schema, '');
  if (Object.keys(diff.tables).length) {
    out.push('| Table | changed | added | removed |', '| --- | --- | --- | --- |');
    for (const [name, t] of Object.entries(diff.tables)) {
      out.push(`| ${name} | ${t.changed.length} | ${t.added.length} | ${t.removed.length} |`);
    }
    out.push('');
  }
  for (const [name, t] of Object.entries(diff.tables)) {
    const meta = to.tables[name] ?? from.tables[name];
    out.push(`## ${name}`, '');
    if (t.added.length) out.push('### Added', '', ...limited(t.added, (r) => [rowLine(meta, r)]), '');
    if (t.removed.length) {
      const old = from.tables[name] ?? meta;
      out.push('### Removed', '', ...limited(t.removed, (r) => [rowLine(old, r)]), '');
    }
    if (t.changed.length) {
      out.push('### Changed', '');
      out.push(...limited(t.changed, (r) => [`**${title(r.label)}**`, '', ...r.columns.flatMap(changeLines), '']));
    }
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { breaking: { type: 'boolean' }, 'from-version': { type: 'string' } },
  });
  if (positionals.length !== 2) {
    console.error('usage: node tools/compare.mjs <from> <to> [--breaking] [--from-version v1.2.3]');
    process.exit(2);
  }
  const keys = readKeys();
  const from = snapshot(openSide(positionals[0]), keys, { old: true });
  const to = snapshot(openSide(positionals[1]), keys);
  const diff = compare(from, to);
  const level = levelOf(diff, values);
  const previous = values['from-version'];
  console.log(render(diff, to, from));
  console.log(
    level
      ? `Level: ${level}${previous ? `, next version: ${nextVersion(previous, level)}` : ''}`
      : 'No difference.',
  );
}
