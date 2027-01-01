# Rolling out a release

A rollout puts a numbered [release](releases.md) into a live database. You start it, read what it would change, and approve
it once. It writes the SRD tables and `DataRelease`. It never writes your items.

**Only you approve.** An agent may start a rollout if you ask it to. It never approves one, although GitHub may let it,
because it works with your login.

## Start one

1. On GitHub: **Actions → Rollout → Run workflow**, on the branch `main`.
2. Fill in:

   | Field | What it is |
   | --- | --- |
   | `version` | The release, as on the [releases page](https://github.com/omnomnom-org/dnd-db/releases): `v1.1.0` |
   | `target` | `staging` (the empty rehearsal database) or `production` (the live one) |
   | `accept_drift` | Leave off. A plan that stops tells you when you need it. |
   | `accept_removed` | Leave empty. A plan that stops gives the number. |
   | `items_exported` | Leave off. A plan that stops tells you when to [export your items](#export-your-items). |

3. Wait for the job **Plan**, and read its summary on the page of the run.
4. **Review deployments → tick the target → Approve and deploy.** To say no, choose **Reject**.
5. The job **Apply** asks GitHub that you approved, plans again, loads, and compares. It is done when its summary ends with
   "**v1.1.0 is live.**"

**Change nothing in the database from the plan until "is live".** The approval holds to the plan: **Apply** stops when a row
that the load would remove or overwrite is no longer the same. But what is written into a table of the release after **Apply**
has planned, while the load is on its way, is overwritten without a word.

What is live: the **Deployments** on the front page of the repository link the release of `production` and of `staging`. The
database itself holds the number too, in the table `DataRelease`.

While a run waits for your approval, no other rollout starts. Reject or cancel an old run that you do not want.

The tool does not rely on the settings of GitHub alone. **Plan** stops when the environment of the target asks for no
reviewer, and **Apply** stops when GitHub records no approval of this run for it. The secret `PLAN_KEY`, any random text of
32 characters or more, lets the approval hold to your rows without a word about them in the log.

Cloudflare's free plan lets an account write 100,000 rows a day. One load writes about 26,800 (counted on a local D1), so
count your tries on such a day.

## What the plan says

- **Nothing stands in the way**, or **Stopped** with the reasons. A stopped plan changes nothing.
- **The database holds:** the release of the last rollout.
- **Migrations to run:** new tables or columns that come before the rows.
- **Changed by hand since ...** or **Differences from ...**: how many rows of each table are not as in the release. The first
  rollout of a database has no release to compare with, so everything that differs counts.
- **Rows of yours that would be removed:** rows that no release knows. Counts only.
- **What your items point to:** whether every item still points to the same rarity, category, class, species and spell.
- **What the load would change:** the rows that are added, removed and changed, by name.

**The logs of this repository are public.** So the plan shows only what stands in a release. A value you changed by hand is
shown as "a value no release has", and rows of your own appear as numbers per table. To see their names, run the plan on
[your own computer](#on-your-own-computer) with `--names`.

## When it stops

### Before your approval: nothing changed

| The summary says | What to do |
| --- | --- |
| there is no release, or the version is written wrong | Take the number from the releases page. |
| the release is not immutable | Switch on "immutable releases" in the settings of the repository, and make a new release. |
| a file of the release is missing, or its sha256 differs; the tag is not reachable from `main`; release.sql does not end with its marker | Do not use this release. Take another, or make a new one. |
| the version has a lower first number than the live one | You cannot go back past a dropped or changed table. Roll out a newer release instead. |
| the database is not what its migrations make, or ran a migration no release has | Somebody changed a table by hand, or a newer release is needed. Find out which before you try again. |
| the database has tables, but no record of its migrations | Ask for help: the database has to be told which migrations it has. |
| the guard refuses the release | Do not use this release. Report it. |
| rows are not from the SRD | Rows you made yourself, marked as from another book, in tables a load fills. There is no button past this. Run the plan with `--names`, save them and delete them, or ask for tables of their own. |
| the database was changed by hand | Read what differs. To overwrite it, start again with `accept_drift`. |
| rows that no release knows would be removed | To remove them, start again with `accept_drift` and `accept_removed` set to the number shown. To keep them, do not roll out. |
| links of item rows would point to a row that is gone | Change those items first (`--names` does not list them; use your app), or choose a release that keeps the row. |
| links of item rows would point to something else | If no release on the way was made to touch items, report it. Otherwise export your items and start again with `items_exported`. |
| export your items first | [Export them](#export-your-items), then start again with `items_exported`. |
| a load into a copy of the database fails | The release does not fit the rows the database has now. Report it with the words in brackets. |
| the database changed within five minutes | A load that did not finish may still be running. Wait ten minutes and start again. |
| Cloudflare refuses the token, or no connection | Check the two secrets of the environment; start again. |
| the secret `PLAN_KEY` is missing or too short | Make one (`openssl rand -hex 32`, or a password manager) and save it as a secret of the repository. |
| the environment does not ask for a reviewer | Settings → Environments → the target: tick **Required reviewers**, add yourself, choose **Save protection rules**. |
| GitHub did not answer as it should | Read what it said. If it names the environment or the approval, check the setting above; else start again. |

### After your approval

| The summary says | State of the database | What to do |
| --- | --- | --- |
| GitHub records no approval of this run | As before. | Check **Required reviewers** of the environment, start a new run, approve it. |
| this run was started a second time | As before. | Do not use "Re-run": start a new run. |
| this plan is not the one that was approved | As before. Something changed: the database, the release, or a row that would go. | Start again, and read the new plan. |
| a migration failed | Migrations that ran before it stay. The load did not start. | Fix the cause, start again. |
| the load failed | Either the old rows or the new ones: D1 undoes a file that fails, but after a lost connection it may have finished it. | Start again. |
| the load ran, but the database could not be read back | The load took effect; it was not compared. | Start again. |
| the load ran, but the database differs | New rows, something is not as in the release. | Roll out the version before. |
| the items are not as before | The same. If you edited an item while the rollout ran, that is the reason. | Else: compare with your export, see [the last way out](#the-last-way-out-time-travel). |
| nothing: the run broke off (cancelled, timed out, the runner died) | The load may still finish by itself. | Start again. The run sees the unfinished load, reads the database twice, five minutes apart, and goes on only when both are the same. It may need `accept_drift`. |

The database answers nobody while a load runs, and the app shows errors for that time.

## Go back

Roll out the release before: the same button, with its number. It is a normal rollout, with a plan and your approval.

- Rows that the newer release added are removed, and changed values are set back.
- New tables and columns stay; they do no harm.
- A release with a lower **first** number (`v1.x` when `v2.x` is live) is refused.

Going back does not set your items back. If an item was edited to fit the newer release, edit it again.

## Rehearse a failed load

To see on Cloudflare itself that a load which fails changes nothing. **On `staging` only**, once `v1.0.0` is live there. It
loads `v1.1.0` with one broken line at its end, from your own computer, set up as [below](#on-your-own-computer). Run these
in the folder of the repository, one by one:

```bash
gh release download v1.1.0 --repo omnomnom-org/dnd-db --dir /tmp/rehearsal --pattern release.sql
```

```bash
printf "\nINSERT INTO Rarity (rarityName) VALUES ('fails');\n" >> /tmp/rehearsal/release.sql
```

```bash
npx wrangler@4.177.0 d1 execute dnd-db-staging --remote --file /tmp/rehearsal/release.sql
```

Answer `y` when it asks. It **must end with an error** (`NOT NULL constraint failed`).

```bash
node --no-warnings tools/rollout.mjs verify v1.0.0 --target staging --remote
```

It must say "The database is the same as v1.0.0." If it says anything else, do not roll out to `production`.

```bash
rm -r /tmp/rehearsal
```

## Export your items

Needed when a plan asks for `items_exported`, and a good idea before any rollout of `production`. On your own computer, in
your home folder and **never in a folder of a repository**:

```bash
mkdir -p ~/dnd-private && cd ~/dnd-private
npx wrangler@4.177.0 login
npx wrangler@4.177.0 d1 export dnd-db --remote --table Item --table ItemVariant --table ItemAttunementReq \
  --table ItemSpell --output item-$(date +%F).sql
grep -c '^INSERT INTO "\?Item"\?[ (]' item-$(date +%F).sql   # must be the number of your items
```

The database answers nobody while it exports. The file holds text from outside the SRD: never put it into a pull request, an
issue or a chat.

## The last way out: Time Travel

Only if the rows are broken and no rollout repairs them. Time Travel sets the **whole database** back to a point in time.
**Every edit of an item since then is lost**, and so are the app's other writes.

1. [Export your items](#export-your-items) as they are now.
2. Take the bookmark from the summary of the job **Apply**, which wrote it before it changed anything.
3. `npx wrangler@4.177.0 d1 time-travel restore dnd-db --bookmark=<bookmark>`
4. Put back, by hand, the item edits that are in the export of step 1 and missing now.

No workflow does this. D1 keeps this history for 30 days (7 on the free plan).

## On your own computer

To see the names of your rows that stand in the way. It reads the database and writes nothing.

```bash
git pull && git fetch --tags
npm ci --ignore-scripts
npx wrangler@4.177.0 login
node --no-warnings tools/rollout.mjs plan v1.1.0 --target production --remote --names
```

It needs Node.js (the version in `.node-version`), git, Python 3, and the [GitHub CLI](https://cli.github.com), logged in.
The output names your rows: do not paste it into an issue, a pull request or a chat.

To try a rollout without Cloudflare, on a local database in a folder of your choice:

```bash
node --no-warnings tools/rollout.mjs apply v1.1.0 --target staging --local /tmp/d1
node --no-warnings tools/rollout.mjs verify v1.1.0 --target staging --local /tmp/d1
```
