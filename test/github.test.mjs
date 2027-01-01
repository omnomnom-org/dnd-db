// tools/github.mjs against a `gh` that keeps its releases in a folder. What GitHub itself does is not tested here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { last, publish, since } from '../tools/github.mjs';
import { makeRelease } from '../tools/release.mjs';
import { root } from './data.mjs';

// state.json: { releases: [{ tagName, isDraft, files: {name: base64} }], tags: [], pulls: {sha: [labels]}, calls: [] }
const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const file = process.env.FAKE_GH;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args.slice(0, 2).join(' '));
const done = (out) => { fs.writeFileSync(file, JSON.stringify(state)); if (out !== undefined) process.stdout.write(JSON.stringify(out)); process.exit(0); };
if (state.fail && args.join(' ').startsWith(state.fail)) { process.stderr.write('HTTP 502'); process.exit(1); }
const [a, b, tag] = args;
const release = state.releases.find((r) => r.tagName === tag);
if (a === 'api' && b.includes('matching-refs')) done(state.tags.map((t) => ({ ref: 'refs/tags/' + t })));
if (a === 'api') done([{ labels: (state.pulls[b.split('/').at(-2)] ?? []).map((name) => ({ name })) }]);
if (b === 'list') done(state.releases.map((r) => ({ tagName: r.tagName, isDraft: r.isDraft, isPrerelease: false })));
if (b === 'download') {
  const dir = args[args.indexOf('--dir') + 1];
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(release.files)) fs.writeFileSync(path.join(dir, name), Buffer.from(content, 'base64'));
  done();
}
if (b === 'create') { state.releases.push({ tagName: tag, isDraft: true, files: {}, notes: fs.readFileSync(0, 'utf8'), target: args[args.indexOf('--target') + 1] }); done(); }
if (b === 'upload') { if (!release.isDraft) process.exit(1); for (const f of args.slice(3)) release.files[path.basename(f)] = fs.readFileSync(f).toString('base64'); done(); }
if (b === 'edit') { release.isDraft = false; state.tags.push(tag); done(); }
if (b === 'delete') { state.releases.splice(state.releases.indexOf(release), 1); done(); }
process.exit(2);
`;

const COMMIT = 'a'.repeat(40);
let tmp;
let files;
const path = process.env.PATH;
const state = () => JSON.parse(readFileSync(process.env.FAKE_GH, 'utf8'));
const set = (changes) =>
  writeFileSync(process.env.FAKE_GH, JSON.stringify({ releases: [], tags: [], pulls: {}, calls: [], ...changes }));

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dnd-db-github-'));
  mkdirSync(join(tmp, 'bin'));
  writeFileSync(join(tmp, 'bin/gh'), FAKE_GH);
  chmodSync(join(tmp, 'bin/gh'), 0o755);
  process.env.PATH = `${join(tmp, 'bin')}${delimiter}${path}`;
  process.env.FAKE_GH = join(tmp, 'state.json');
  files = join(tmp, 'new');
  makeRelease({ root, out: files, commit: COMMIT });
});
after(() => {
  process.env.PATH = path;
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => set({}));

test('before the first release there is none, and nothing is downloaded', () => {
  assert.equal(last(join(tmp, 'last')), null);
  assert.ok(!existsSync(join(tmp, 'last')));
});

test('a release is a draft until its files are on it, and the last one comes back whole', () => {
  assert.equal(publish(files), 'v1.0.0');
  const calls = state().calls.filter((c) => /release (create|upload|edit)/.test(c));
  assert.deepEqual(calls, ['release create', 'release upload', 'release edit']);
  const [release] = state().releases;
  assert.equal(release.target, COMMIT);
  assert.match(release.notes, /^# Data release v1\.0\.0/);
  assert.deepEqual(Object.keys(release.files).sort(), ['changes.md', 'data.tar.gz', 'manifest.json', 'release.sql', 'schema.sql']);
  assert.equal(last(join(tmp, 'last')), 'v1.0.0');
  assert.deepEqual(readFileSync(join(tmp, 'last/data.tar.gz')), readFileSync(join(files, 'data.tar.gz')));
});

test('the highest number is the last release, and drafts do not count', () => {
  publish(files);
  const { releases, tags } = state();
  const as = (tagName, isDraft) => {
    const manifest = JSON.parse(Buffer.from(releases[0].files['manifest.json'], 'base64'));
    const text = Buffer.from(JSON.stringify({ ...manifest, version: tagName })).toString('base64');
    return { tagName, isDraft, files: { ...releases[0].files, 'manifest.json': text } };
  };
  set({ releases: [as('v1.9.0'), as('v1.10.0'), as('v1.2.0'), as('v2.0.0', true)], tags });
  assert.equal(last(join(tmp, 'last')), 'v1.10.0');
});

test('when GitHub fails or a file is not the released one, the step fails and does not go on as if there were none', () => {
  publish(files);
  const published = state();
  for (const fail of ['release list', 'release download']) {
    set({ ...published, fail });
    assert.throws(() => last(join(tmp, 'last')), /502/);
  }
  set({ tags: ['v1.0.0'] });
  assert.throws(() => last(join(tmp, 'last')), /a tag v1\.0\.0 but no published release/);
  set({ fail: 'api' });
  assert.throws(() => last(join(tmp, 'last')), /502/);
  published.releases[0].files['release.sql'] = Buffer.from('DELETE FROM Spell;').toString('base64');
  set(published);
  assert.throws(() => last(join(tmp, 'last')), /release\.sql is not the file its manifest names/);
});

test('a number is never used twice; a draft that a failed run left is made anew', () => {
  publish(files);
  assert.throws(() => publish(files), /v1\.0\.0 is released already/);
  set({ tags: ['v1.0.0'] });
  assert.throws(() => publish(files), /the tag v1\.0\.0 exists already/);
  set({ releases: [{ tagName: 'v1.0.0', isDraft: true, files: {} }] });
  assert.equal(publish(files), 'v1.0.0');
  assert.equal(state().releases.length, 1);
  assert.equal(state().releases[0].isDraft, false);
});

test('labels of every pull request since the last release count, and an older commit is left alone', () => {
  const repo = mkdtempSync(join(tmp, 'git-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
  git('init', '-q');
  const [one, two, three] = ['one', 'two', 'three'].map((name) => {
    git('commit', '-q', '--allow-empty', '-m', name);
    return git('rev-parse', 'HEAD');
  });
  const released = (commit) => {
    const dir = mkdtempSync(join(tmp, 'released-'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ commit }));
    return dir;
  };
  set({ pulls: { [one]: ['touches-items'], [two]: ['breaking'] } });
  const nothing = { older: false, breaking: false, touches_items: false };
  assert.deepEqual(since(released(one), three, repo), { ...nothing, breaking: true });
  assert.deepEqual(since(released(two), three, repo), nothing);
  assert.deepEqual(since(released(three), two, repo), { ...nothing, older: true });
  assert.deepEqual(since(join(tmp, 'no-release'), three, repo), nothing);
  git('checkout', '-q', '-b', 'side', one);
  git('commit', '-q', '--allow-empty', '-m', 'side');
  assert.throws(() => since(released(two), git('rev-parse', 'HEAD'), repo), /not in the history/);
});

// The workflows cannot run here. What they hand to the guard and to check-upgrade is pinned as it is written.
test('on main the permissions are the labels of what was merged, and nothing grants one by itself', () => {
  const workflow = (name) => readFileSync(join(root, '.github/workflows', name), 'utf8');
  const label = (input, name) => `\${{ inputs.${input} || contains(github.event.pull_request.labels.*.name, '${name}') }}`;
  const grants = [...workflow('check.yml').matchAll(/^ +(BREAKING|TOUCHES_ITEMS): (.*)$/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(grants, [
    ['TOUCHES_ITEMS', label('touches_items', 'touches-items')],
    ['BREAKING', label('breaking', 'breaking')],
    ['TOUCHES_ITEMS', label('touches_items', 'touches-items')],
  ]);
  assert.equal(workflow('check.yml').match(/type: boolean\n +default: false/g).length, 2);
  const release = workflow('release.yml');
  for (const input of ['breaking', 'touches_items']) {
    assert.ok(release.includes(`      ${input}: \${{ needs.labels.outputs.${input} == 'true' }}\n`), input);
    assert.ok(release.includes(`      ${input}: \${{ steps.since.outputs.${input} }}\n`), input);
  }
  // The label reaches the manifest.
  const make = release.slice(release.indexOf('- name: Make the files'), release.indexOf('- name: Say why'));
  assert.match(make, /TOUCHES_ITEMS: \$\{\{ needs\.labels\.outputs\.touches_items \}\}/);
  assert.match(make, /args\+=\(--touches-items\)/);
});
