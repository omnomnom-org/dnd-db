// seed/ is what the generator makes from the source data: no file is edited, added or left
// out by hand. Needs a 5e-bits/5e-srd-api checkout at the pinned commit, in SRD_SOURCE or
// beside this repository as ../5e-srd-api.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const generator = join(root, 'scripts/srd/build-srd-seed.mjs');
const source = resolve(root, process.env.SRD_SOURCE ?? '../5e-srd-api');

const inTempDir = (body) => {
  const dir = mkdtempSync(join(tmpdir(), 'srd-seed-'));
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const generate = (checkout, out) =>
  spawnSync(process.execPath, [generator, checkout, out], { encoding: 'utf8' });

test('seed/ is what the generator makes', () => {
  assert.ok(existsSync(source), `no source data at ${source}; see README.md`);
  inTempDir((out) => {
    const run = generate(source, out);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(join(root, 'seed')).sort(), readdirSync(out).sort());
    for (const name of readdirSync(out)) {
      const committed = readFileSync(join(root, 'seed', name));
      assert.ok(
        committed.equals(readFileSync(join(out, name))),
        `seed/${name} is not what the generator makes`,
      );
    }
  });
});

test('refuses a source at another commit, and writes nothing', () => {
  inTempDir((dir) => {
    const git = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    git('init', '--quiet');
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
    const commit = git(...identity, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'other',
      '--allow-empty');
    assert.equal(commit.status, 0, commit.stderr);

    const out = join(dir, 'out');
    const run = generate(dir, out);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /error: data is at [0-9a-f]{40}, the script was checked against/);
    // It stopped there, and did not go on until it missed a file.
    assert.doesNotMatch(run.stderr, /ENOENT/);
    assert.equal(existsSync(out), false);
  });
});

test('refuses a source that is not a git checkout', () => {
  inTempDir((dir) => {
    const run = generate(dir, join(dir, 'out'));
    assert.equal(run.status, 1);
    assert.match(run.stderr, /error: data is at unknown/);
    assert.doesNotMatch(run.stderr, /ENOENT/);
  });
});
