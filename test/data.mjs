// What the tests of the releases share: the database the repository's files make.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, migrated } from '../tools/compare.mjs';

export const root = fileURLToPath(new URL('..', import.meta.url));

export const sqlFiles = (dir) =>
  readdirSync(join(root, dir))
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => [`${dir}/${f}`, readFileSync(join(root, dir, f), 'utf8')]);

export const emptyDb = () => migrated(sqlFiles('migrations'));

/** The database as a release would leave it: every seed but the item backfill. */
export function seededDb() {
  const db = emptyDb();
  load(db, sqlFiles('seed').filter(([n]) => !n.includes('items-backfill')).map(([, sql]) => sql).join('\n'));
  return db;
}
