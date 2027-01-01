// What the workflows ask GitHub about releases, through the `gh` of the runner. GH_TOKEN and GH_REPO say whose.
//
//   node tools/github.mjs last <folder>          downloads the files of the last release, or says that there is none yet
//   node tools/github.mjs since <folder> <sha>   what came after it: older, breaking, touches_items (GITHUB_OUTPUT)
//   node tools/github.mjs publish <folder>       releases the files of a new release: draft, files, publish
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from './compare.mjs';
import { ASSETS } from './release.mjs';

const NOTES = 100_000; // characters; GitHub takes 125,000

// Exported for the rollout, which asks the same things about the releases it loads.
export const gh = (args, options) =>
  execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
export const api = (path) => JSON.parse(gh(['api', `repos/{owner}/{repo}/${path}`]));
export const releases = () => JSON.parse(gh(['release', 'list', '--limit', '1000', '--json', 'tagName,isDraft,isPrerelease']));
const tags = () =>
  api('git/matching-refs/tags/v')
    .map((t) => t.ref.replace('refs/tags/', ''))
    .filter((t) => VERSION.test(t));

const newestFirst = (a, b) => b.localeCompare(a, 'en', { numeric: true });
const manifestOf = (dir) => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));

/** The version of the last release, its files now in `dir`; null when there has never been one. */
export function last(dir) {
  rmSync(dir, { recursive: true, force: true });
  const published = releases()
    .filter((r) => !r.isDraft && !r.isPrerelease && VERSION.test(r.tagName))
    .map((r) => r.tagName)
    .sort(newestFirst);
  if (!published.length) {
    // A tag without its release means the list is not the truth: going on would check against nothing.
    const left = tags();
    if (left.length) throw new Error(`there is a tag ${left[0]} but no published release`);
    return null;
  }
  const version = published[0];
  gh(['release', 'download', version, '--dir', dir]);
  checkFiles(dir, version);
  return version;
}

/** The manifest of a downloaded release, once every file it names has the sha256 it names. */
export function checkFiles(dir, version) {
  const manifest = manifestOf(dir);
  if (manifest.version !== version) throw new Error(`release ${version} holds the manifest of ${manifest.version}`);
  for (const [name, sum] of Object.entries(manifest.files)) {
    const found = createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');
    if (found !== sum) throw new Error(`release ${version}: ${name} is not the file its manifest names`);
  }
  return manifest;
}

export const isAncestor = (a, b, cwd) => {
  const { status, stderr } = spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd, encoding: 'utf8' });
  if (status !== 0 && status !== 1) throw new Error(`git merge-base ${a} ${b}: ${stderr.trim()}`);
  return status === 0;
};

/**
 * How `head` stands to the commit the last release (in `dir`) was made from: `older` when a newer commit is released
 * already, otherwise which labels the pull requests merged since then carry.
 */
export function since(dir, head, cwd) {
  const found = { older: false, breaking: false, touches_items: false };
  if (!existsSync(dir)) return found;
  const { commit } = manifestOf(dir);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${dir}: no commit in manifest.json`);
  if (!isAncestor(commit, head, cwd)) {
    if (isAncestor(head, commit, cwd)) return { ...found, older: true };
    throw new Error(`the last release was made from ${commit}, which is not in the history of ${head}`);
  }
  const between = execFileSync('git', ['rev-list', `${commit}..${head}`], { cwd, encoding: 'utf8' });
  for (const sha of between.split('\n').filter(Boolean)) {
    const labels = api(`commits/${sha}/pulls`).flatMap((pull) => pull.labels.map((l) => l.name));
    found.breaking ||= labels.includes('breaking');
    found.touches_items ||= labels.includes('touches-items');
  }
  return found;
}

/** Makes the release of the files in `dir` and returns its version. Refuses a number that is taken. */
export function publish(dir) {
  const { version, commit } = manifestOf(dir);
  if (!VERSION.test(version) || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`${dir}: manifest.json names no version or commit`);
  }
  for (const release of releases().filter((r) => r.tagName === version)) {
    if (!release.isDraft) throw new Error(`${version} is released already`);
    gh(['release', 'delete', version, '--yes']); // left by a run that did not finish
  }
  if (tags().includes(version)) throw new Error(`the tag ${version} exists already`);
  const notes = readFileSync(join(dir, 'changes.md'), 'utf8');
  const shown =
    notes.length > NOTES ? `${notes.slice(0, NOTES)}\n\n(Cut here. The whole text is in changes.md.)\n` : notes;
  gh(['release', 'create', version, '--draft', '--target', commit, '--title', version, '--notes-file', '-'], {
    input: shown,
  });
  // The files go on while it is a draft: once published, an immutable release takes no more.
  gh(['release', 'upload', version, ...ASSETS.map((name) => join(dir, name))]);
  gh(['release', 'edit', version, '--draft=false', '--latest']);
  return version;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, dir, head] = process.argv.slice(2);
  try {
    if (command === 'last' && dir) {
      const version = last(dir);
      console.log(version ? `The last release is ${version}; its files are in ${dir}` : 'No release yet.');
    } else if (command === 'since' && dir && head) {
      const out = Object.entries(since(dir, head))
        .map(([name, value]) => `${name}=${value}\n`)
        .join('');
      process.stdout.write(out);
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, out);
    } else if (command === 'publish' && dir) {
      console.log(`${publish(dir)} is released.`);
    } else {
      throw new Error('use: last <folder> | since <folder> <sha> | publish <folder>');
    }
  } catch (err) {
    console.error(`FAIL ${err.message}`);
    process.exit(1);
  }
}
