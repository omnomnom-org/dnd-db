# dnd-db

The game database `dnd-db`, a [Cloudflare D1](https://developers.cloudflare.com/d1/) (SQLite) database with the classes, spells,
species, monsters and equipment of the System Reference Document 5.2.1. This repository holds its tables, its SRD rows and the
scripts that make and release them. The HTTP API that serves the database is [dnd-db-rest](https://github.com/omnomnom-org/dnd-db-rest);
[dnd-app](https://github.com/omnomnom-org/dnd-app) is a user of it.

| Path | Holds |
| --- | --- |
| `migrations/` | The tables, in numbered files. An applied file is never edited or renamed: a change is a new file. |
| `seed/` | The rows, in seven files. They are generated, never edited by hand. |
| `scripts/srd/` | The generator of `seed/`, its check, and the stat blocks the source data lacks. |
| `tools/` | The release (make, compare, guard, publish), the rollout, and the check of an empty database. |
| `test/` | The tests. |
| [`docs/releases.md`](docs/releases.md) | What a release is, how to read its `changes.md`, and the rules for a change. |
| [`docs/rollout.md`](docs/rollout.md) | How to put a release into a database, what to do when it stops, and how to go back. |
| [`docs/schema-plan.md`](docs/schema-plan.md) | What the tables are for, and where the data comes from. |

## Releases and rollouts

A push to `main` that changes the data makes a numbered [release](docs/releases.md), a set of files. Merging here changes nothing
live: only the [Rollout](docs/rollout.md) workflow writes a release into a database, and it is started and approved by hand.

**Until the first release has been rolled out into the live database, that database is loaded as before**, by hand, from `seed/srd/` of dnd-db-rest
([how](https://github.com/omnomnom-org/dnd-db-rest#srd-seed-data-seedsrd)). So an urgent correction goes into both places: here, and
in the old one (the generator and `docs/db/seed/` in dnd-app, and the copy in `seed/srd/` of dnd-db-rest).

## Items are not here

The `Item` table, and the rows that hang on it (`ItemVariant`, `ItemAttunementReq`, `ItemSpell`), belong to the live database. **A row
of `Item` is never in this repository.** `seed/07-items-backfill.sql` adds no item: it fills in new columns of items that are already
there, found by name, and adds their rarity tiers and attunement rules.

## Make the rows

You need Node.js (the version in `.node-version`) and git; there are no packages to install for this (only the rollout needs
wrangler, and its test on a local D1 is skipped without it: `npm ci --ignore-scripts`). The source is
[5e-bits/5e-srd-api](https://github.com/5e-bits/5e-srd-api) at one pinned commit, here cloned beside this repository:

```bash
git clone https://github.com/5e-bits/5e-srd-api ../5e-srd-api
git -C ../5e-srd-api checkout 05c109ea1f6b5445960b645ded48ad9c6a8df7b0

npm run srd:seed -- ../5e-srd-api   # rewrites seed/*.sql
npm run srd:check                   # the seeds load twice, over a few made-up items
npm run db:check                    # an empty database: migrations, seeds, foreign keys, integrity, rows per table
npm test                            # reads ../5e-srd-api, or the folder in SRD_SOURCE
```

The generator refuses a source at any other commit. A newer source is a change of its own: the pinned commit is in
`scripts/srd/build-srd-seed.mjs` and `.github/workflows/check.yml`, and the row counts are in `scripts/srd/check-srd-seed.mjs` and
`tools/rows.json`.

## Try the rows on your own computer

As a SQLite file, to open with any SQLite tool (the file must not exist yet):

```bash
npm run db:check -- dnd.sqlite
```

Or in the local copy of D1 that wrangler runs, which keeps its data in `.wrangler/`:

```bash
npx wrangler@4.177.0 d1 migrations apply dnd-db --local
for f in seed/*.sql; do npx wrangler@4.177.0 d1 execute dnd-db --local --file "$f" || break; done
npx wrangler@4.177.0 d1 execute dnd-db --local --command "SELECT count(*) FROM Spell"
```

Keep the `--local`: `wrangler.jsonc` names the live database.

## License

This repository is public. Only material from the SRD and our own work belongs here, never text from another book and never an export
of the live `Item` table.

- **The data** (tables, rows and documents, and the stat blocks in `scripts/srd/extra-monsters.json`): [CC BY 4.0](LICENSE). It builds
  on the SRD 5.2.1 by Wizards of the Coast LLC. Whoever passes it on has to keep the credit in [NOTICE](NOTICE).
- **The code** (scripts, tests and workflows): [MIT](LICENSE-CODE).
