"""Refuses anything a release may not do. Refuses by default.

Runs the exact files on an empty in-memory SQLite and lets SQLite say what every statement does:

- release.sql may read, may write the tables that keys.json gives to the releases, and may add a row to DataRelease.
- A migration from 0004 on may also make, change and drop tables, indexes and views, but no trigger. One that reaches an
  item table, or drops a table an item table points to, needs --touches-items (the label of the pull request). 0001 to
  0003, and those the release before already has (--previous), are applied already and are only run.

A file that the guard checks must hold a statement, and none longer than D1 takes.

    python3 -I tools/guard.py [--touches-items] [--previous DIR] [--root DIR] [release.sql]

Python and its standard library only.
"""

import argparse
import json
import pathlib
import re
import sqlite3
import sys

APPLIED = 3  # migrations up to this number were in the live database before there were releases
MAX_STATEMENT = 100_000  # bytes, the longest statement D1 takes
# What is stepped over to find where a statement ends: a text, a quoted name and a comment may hold a semicolon.
SKIP = re.compile(
    r"""'[^']*(?:''[^']*)*'|"[^"]*(?:""[^"]*)*"|`[^`]*(?:``[^`]*)*`|\[[^\]]*\]|--[^\n]*|/\*[\s\S]*?\*/|;"""
)
BARE = re.compile(r"\A(?:\s|--[^\n]*(?:\n|\Z)|/\*[\s\S]*?\*/)+")  # what stands before a statement

READ = {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_RECURSIVE}
WRITE = {sqlite3.SQLITE_INSERT, sqlite3.SQLITE_UPDATE, sqlite3.SQLITE_DELETE}
# What a migration may do besides, with the argument of the authorizer that names the table (or view).
SCHEMA = {
    sqlite3.SQLITE_CREATE_TABLE: 0,
    sqlite3.SQLITE_DROP_TABLE: 0,
    sqlite3.SQLITE_ALTER_TABLE: 1,
    sqlite3.SQLITE_CREATE_INDEX: 1,
    sqlite3.SQLITE_DROP_INDEX: 1,
    sqlite3.SQLITE_CREATE_VIEW: 0,
    sqlite3.SQLITE_DROP_VIEW: 0,
    sqlite3.SQLITE_REINDEX: 0,
}
NAMES = {getattr(sqlite3, n): n[7:] for n in dir(sqlite3) if n.startswith("SQLITE_") and n[7:] in (
    "INSERT UPDATE DELETE SELECT CREATE_TABLE DROP_TABLE ALTER_TABLE CREATE_INDEX DROP_INDEX CREATE_VIEW DROP_VIEW "
    "CREATE_TRIGGER CREATE_TEMP_TRIGGER DROP_TRIGGER DROP_TEMP_TRIGGER CREATE_TEMP_TABLE CREATE_TEMP_VIEW "
    "CREATE_VTABLE DROP_VTABLE PRAGMA ATTACH DETACH TRANSACTION SAVEPOINT ANALYZE").split()}


class Refused(Exception):
    pass


def run(db, name, sql, allowed):
    """Runs `sql`, refusing what `allowed(action, first, second, schema)` does not say yes to."""
    denied = []

    def authorize(action, first, second, schema, _trigger):
        if allowed(action, first, second, schema):
            return sqlite3.SQLITE_OK
        denied.append(f"{NAMES.get(action, action)} {first or ''} {second or ''}".strip())
        return sqlite3.SQLITE_DENY

    db.set_authorizer(authorize)
    try:
        db.executescript(sql)
    except sqlite3.Error as error:
        raise Refused(f"{name}: {f'not allowed: {denied[0]}' if denied else error}") from None
    finally:
        db.set_authorizer(None)
    if denied:
        raise Refused(f"{name}: not allowed: {denied[0]}")


def check_statements(name, sql):
    """Refuses a file that says nothing, and a statement that D1 would not take."""
    ends = [match.end() for match in SKIP.finditer(sql) if match.group() == ";"]
    statements = [BARE.sub("", sql[start:end]) for start, end in zip([0, *ends], [*ends, len(sql)])]
    statements = [statement for statement in statements if statement.strip() not in ("", ";")]
    if not statements:
        raise Refused(f"{name}: not allowed: no statement in it")
    for statement in statements:
        size = len(statement.encode())
        if size > MAX_STATEMENT:
            raise Refused(f"{name}: not allowed: a statement of {size} bytes, D1 takes {MAX_STATEMENT}")


def item_schema(db, items):
    """Everything the schema says about the item tables: them, their indexes and their triggers."""
    return sorted(
        (kind, name, sql or "")
        for kind, name, table, sql in db.execute("SELECT type, name, tbl_name, sql FROM sqlite_master")
        if table.lower() in items
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("release", nargs="?", help="the release.sql to check after the migrations")
    parser.add_argument("--touches-items", action="store_true")
    parser.add_argument("--previous", type=pathlib.Path, help="the files of the release before")
    parser.add_argument("--root", default=pathlib.Path(__file__).resolve().parent.parent, type=pathlib.Path)
    args = parser.parse_args()

    keys = json.loads((args.root / "tools" / "keys.json").read_text())
    owned = {table.lower() for table in keys["release"]}
    items = {table.lower() for table in keys["live"]}
    marker = {table.lower() for table in keys["marker"]}

    def release(action, first, _second, schema):
        if action in READ:
            return True
        if action not in WRITE or schema != "main":
            return False
        return first.lower() in owned or (first.lower() in marker and action == sqlite3.SQLITE_INSERT)

    referenced = set()  # the tables item tables point to, filled in before each migration

    def migration(action, first, second, schema):
        if action in READ:
            return True
        if action == sqlite3.SQLITE_PRAGMA:
            return first.lower() == "defer_foreign_keys"
        if action in WRITE:
            table = first.lower()
            # Making or changing a table writes SQLite's own lists.
            if table in ("sqlite_master", "sqlite_temp_master", "sqlite_sequence"):
                return True
            if schema != "main" or table.startswith(("d1_", "_cf_")):
                return False
        elif action in SCHEMA:
            table = (first, second)[SCHEMA[action]].lower()
            # A table made anew can give its rows other numbers, and the items would point elsewhere.
            if action == sqlite3.SQLITE_DROP_TABLE and table in referenced:
                return args.touches_items
        else:
            return False
        return args.touches_items or table not in items

    # What a release has, every database may have run; release.mjs refuses a change to one of those files.
    applied = APPLIED
    if args.previous:
        last = json.loads((args.previous / "manifest.json").read_text())["lastMigration"]
        applied = max(applied, int(pathlib.PurePosixPath(last).name.split("_")[0]))

    db = sqlite3.connect(":memory:", isolation_level=None)
    db.execute("PRAGMA foreign_keys = ON")
    try:
        before = None
        for path in sorted((args.root / "migrations").glob("*.sql")):
            sql = path.read_text()
            if int(path.name.split("_")[0]) <= applied:
                db.executescript(sql)
                continue
            before = item_schema(db, items)
            # Asked here: the authorizer must not run statements of its own.
            referenced.clear()
            referenced.update(
                row[2].lower() for table in items for row in db.execute(f'PRAGMA foreign_key_list("{table}")')
            )
            check_statements(f"migrations/{path.name}", sql)
            run(db, f"migrations/{path.name}", sql, migration)
            # A change elsewhere can rewrite an item table too: renaming a table it points to does.
            if not args.touches_items and item_schema(db, items) != before:
                raise Refused(f"migrations/{path.name}: not allowed: it changes an item table")
        if args.release:
            sql = pathlib.Path(args.release).read_text()
            check_statements(args.release, sql)
            run(db, args.release, sql, release)
    except Refused as refused:
        print(f"FAIL {refused}", file=sys.stderr)
        return 1
    print(f"OK: nothing refused ({len(owned)} tables a release owns)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
