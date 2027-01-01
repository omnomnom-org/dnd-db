# Releases

A release is the data of one state of `main`, as files with a number, on the
[releases page](https://github.com/omnomnom-org/dnd-db/releases). **A release is not a rollout: no database changes because a release
exists.** There is no workflow that writes to a database yet.

| File | What it is |
| --- | --- |
| `changes.md` | What is different from the release before, for a person to read. It is also the text of the release page. |
| `release.sql` | The load: seeds 01 to 06, then the removal of rows this release no longer has, then one row in `DataRelease`. |
| `data.tar.gz` | `migrations/`, `seed/` and `schema.sql`. |
| `schema.sql` | All tables, as the migrations leave them. |
| `manifest.json` | The version, the commit, the last migration, a sha256 of each other file, and the rows of each table. |

`.github/workflows/release.yml` makes one for every push to `main` that changes what a release holds, and nothing for any other push.
The first is `v1.0.0`. The same commit gives the same bytes.

## What a release holds

`tools/keys.json` lists every table, each in one group:

- **release** (70 tables): the repository owns them. A database that has loaded a release holds its rows and no others of the SRD.
- **live** (`Item`, `ItemVariant`, `ItemAttunementReq`, `ItemSpell`): they belong to the live database. `release.sql` writes none of
  them, and `seed/07-items-backfill.sql` is not part of it. Their columns do count for the version number.
- **unowned** (`MagicItemTable`, `MagicItemTableEntry`): empty, and in no release.
- **marker** (`DataRelease`): which release a database holds.

## The number

| Since the last release | Number |
| --- | --- |
| A table or column is dropped or changes its type | major (`v2.0.0`) |
| A table, column or row is added, or a row removed or renamed | minor (`v1.1.0`) |
| Only values or files are different | patch (`v1.0.1`) |

The tool cannot see that a value now **means** something else. Give such a pull request the label `breaking`: the release is then major.

## Read `changes.md`

It starts with how many rows changed, were added and were removed. Then, where there are any:

- **Links that were lost:** rows that pointed to another row and now point to nothing. This is almost always a mistake.
- **Tables and columns:** what is new, gone or of another type.
- One line for each table with differences, and then its rows **Added**, **Removed** and **Changed**. Rows are called by their names,
  not by numbers. Of a long text only the places that changed are shown, as `was` and `now`. Of a very long list only the first 500.

To compare two states yourself (a state is a SQLite file or a folder with the files of a release):

```bash
gh release download v1.0.0 --repo omnomnom-org/dnd-db --dir dist/last
npm run release -- --previous dist/last     # the next release, from your working tree, into dist/new
npm run compare -- dist/last dist/new
```

## What a pull request is checked for

- `release.sql` is run under a guard (`tools/guard.py`) that refuses everything but writing the rows of release tables.
- A migration may make, change and drop tables, indexes and views, but no trigger. One that reaches an item table needs the label
  `touches-items`, and a new export of the items by the owner before any rollout.
- A database with the last release takes the new one and goes back, with a few invented items (`test/items.sql`) that must not change.

## Rules for a change

- A migration that a release has is never edited, renamed or removed; a change is a new file with the next number.
- Seeds only change rows (`INSERT`, `UPDATE`, `DELETE`, `REPLACE`, `WITH`), one statement at most 100,000 bytes, and only SRD rows.
- A new table gets a line in `tools/keys.json` (with the columns that name a row) and in `tools/rows.json`.
