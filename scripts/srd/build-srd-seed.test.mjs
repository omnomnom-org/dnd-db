// node --test scripts/srd/build-srd-seed.test.mjs (part of npm run srd:check)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const build = join(dirname(fileURLToPath(import.meta.url)), 'build-srd-seed.mjs');

// Runs the generator on an empty folder, which is at no commit and holds no data.
function buildFromNothing(...flags) {
  const empty = mkdtempSync(join(tmpdir(), 'srd-build-'));
  try {
    const args = [build, empty, join(empty, 'out'), ...flags];
    return spawnSync(process.execPath, args, { encoding: 'utf8' });
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}

test('refuses a source at another commit', () => {
  const run = buildFromNothing();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /error: data is at unknown/);
  assert.doesNotMatch(run.stderr, /ENOENT/);
});

test('goes on from another commit when told to', () => {
  const run = buildFromNothing('--any-commit');
  assert.match(run.stderr, /warning: data is at unknown/);
  assert.match(run.stderr, /ENOENT/, 'it did not get as far as reading the data');
});
