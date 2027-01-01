// An applied migration is never edited: wrangler knows it by its file name only, so a
// changed one would not run again. Make a new, numbered migration instead.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

// As they were in omnomnom-org/dnd-db-rest at e5f2cd5, where the live database got them from.
const APPLIED = {
  '0001_baseline.sql': '9051d12a51f1f973f2471714b9d0dc4a856b171265eef2f308b0331b1f85f08d',
  '0002_item_id_guard.sql': '49f5dce38db06abf1b0a6f9cc820b87433aaef15d430985ad54fc46233fd8e34',
  '0003_game_data_tables.sql': 'ec053e45a9a81c7aec390649334b13a274251c2e77c37e2c4bd389229a5fee92',
};

for (const [name, sha256] of Object.entries(APPLIED)) {
  test(`migrations/${name} is the file that was applied`, () => {
    const bytes = readFileSync(new URL(`../migrations/${name}`, import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
  });
}

// wrangler runs what it has not run yet in the order of the names: a second 0003 or a new 0000 would run on a database
// that already has its rows in one order, and on an empty one in another.
test('the migrations are numbered one after the other, one file for each number', () => {
  const names = readdirSync(new URL('../migrations', import.meta.url)).sort();
  names.forEach((name, i) => assert.match(name, new RegExp(`^${String(i + 1).padStart(4, '0')}_\\w+\\.sql$`)));
});
