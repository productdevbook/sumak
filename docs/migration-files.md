# Migration files

`generate` compares the schema with the snapshot of the newest file, and writes the difference:

```bash
sumak migrate generate --name add_posts
```

```text
migrations/20261218143000_add_posts.sql
migrations/meta/20261218143000.snapshot.json
migrations/sumak.sum
```

```sql
-- sumak:statement
CREATE TABLE "posts" ("id" integer PRIMARY KEY NOT NULL, "title" text NOT NULL);
```

Commit all three. The 14 digits are the time in UTC and the id of the migration. The snapshot is the schema after the file, and `sumak.sum` has a checksum of each file.

- A file with a statement that drops or narrows needs `--allow-destructive`; without it nothing is written.
- Findings of [`lintPlan()`](./migrations.md#steps-that-block-or-lose-data-lintplan) are printed on stderr. With `--fail-on warning` a warning stops the command before it writes.
- Steps that commit on their own get a file of their own, such as `CREATE INDEX CONCURRENTLY`.
- A name that changed stops the command until you decide: see [Renames](./cli.md#renames).
- When two branches each add a file, `generate` and `check` say so: `migrations A and B both follow C; delete one and generate it again`.

## Applying the files

`sumak migrate up` checks the files against `sumak.sum`, takes the [migration lock](./migrations.md#locks) and applies what is pending, in the order of the ids:

```text
20261218143000_add_posts.sql
1 applied
```

- A file and its record commit together, so a file that fails leaves nothing. On MySQL, and in a file with `-- sumak:transaction none`, each statement is recorded after it ran. Fix the failed statement, run `sumak migrate hash`, and `up` goes on from there.
- A file that was edited after it was applied is refused. So is one older than the last applied file, unless you pass `--allow-unordered`.
- Without a migration file `up` is an error.

**Statements that lose data.** When a pending file has a `destructive` statement, `up` lists it and asks first. Only `y` or `yes` goes on:

```text
20261218143002_drop_body.sql: ALTER TABLE "posts" DROP COLUMN "body" [destructive]
Apply 1 statement (1 destructive)? [y/N]
```

A CI job has no terminal to ask on. There `up` applies nothing and exits 1, unless you pass `--yes`:

```text
error: 1 destructive statement; pass --yes to apply it without a terminal
```

`sumak migrate status` prints one line per file, and exits 1 when one is failed, modified or missing:

```text
applied 20261218143000_add_posts.sql
pending 20261218143001_add_body.sql
```

The history is the table `sumak_migrations` in the same database:

| Column               | Value                                                        |
| -------------------- | ------------------------------------------------------------ |
| `id`, `name`         | the 14 digits and the file name                              |
| `checksum`           | of the file that was applied                                 |
| `statements_applied` | how many of its statements ran                               |
| `applied_at`         | when it was finished; NULL while a statement is still to run |
| `duration_ms`        | how long it took                                             |

A plan, a comparison and `sumak introspect` leave this table out.

## Headers of a file

You can edit a generated file or write one yourself, named `<14 digits>_<name>.sql`. Run `sumak migrate hash` afterwards; until then `up` stops with `checksum mismatch`.

| Line                                                                  | Meaning                                                                                        |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `-- sumak:statement`                                                  | A statement begins. Without these lines the file is split at each `;` outside `BEGIN … END`.   |
| `-- sumak:statement destructive`                                      | The same, for a statement that drops or narrows.                                               |
| `-- sumak:transaction none`                                           | Runs outside a transaction. On SQLite `up` then needs `--no-lock`.                             |
| `-- sumak:rebuild`                                                    | Rebuilds a SQLite table, with the rules of [a rebuild](./migrations.md#sqlite-table-rebuilds). |
| `-- sumak:drops foreign key "posts" ("author_id") REFERENCES "users"` | The rebuild may lose this foreign key.                                                         |
| `-- sumak:baseline`, `-- sumak:replaces <ids>`                        | Written by `baseline` and `squash`.                                                            |

- The semicolons inside `BEGIN … END` of a trigger or a routine and inside `$$ … $$` do not split the file, and on SQL Server a line `GO` does. `DELIMITER` is not SQL: leave it out.
- `generate` writes `sumak:drops` when the schema removes the key. If a rebuild would lose a key that only the database has, `up` and `verify` fail and print the line to add.
- An unknown `-- sumak:` line is an error.

## Checking files in CI

`sumak migrate check` needs no database. It exits 2 and prints the steps when somebody changed the schema and forgot `generate`:

```sql
-- alter_table
ALTER TABLE "posts" ADD COLUMN "body" text;
```

`sumak migrate check --against live` compares the database with the newest snapshot, and finds what was changed by hand. It exits 1 while a file is still to be applied, and 2 on a difference:

```text
index ix_x exists only in live
column posts.mood is missing in live
```

`sumak migrate verify` runs the pending files on the database in one transaction and rolls it back. It also counts the [rows that forbid a step](./migrations.md#rows-that-forbid-a-step):

```text
error: 20261218143001_title_required.sql: cannot make posts.title NOT NULL: 1 row has a NULL in it. Nothing was changed; fill it first.
```

- It stops at the first file with `-- sumak:transaction none` and names the files it did not run.
- MySQL and MariaDB commit every DDL statement, so there use `sumak migrate verify --shadow`. It applies all files to the empty database of `migrate.shadow` and compares the result with the schema; exit code 2 is a difference. A database that has a table is refused, and sumak drops nothing there afterwards.

## A database that has its tables already

`sumak migrate baseline` starts the history of an existing database. The database must match the schema: otherwise the command prints the plan and writes nothing. It writes a first file and records it without running it:

```text
migrations/20261218143000_baseline.sql
```

Run `baseline` once more against each other environment that has the tables. In an empty one run `up`, which creates them from the same file.

## Squashing old files

`squash` writes one baseline in the place of every file up to an id, and deletes those files. It opens no database.

```bash
sumak migrate squash --through 20261218143001
```

```sql
-- sumak:baseline
-- sumak:replaces 20261218143000 20261218143001
-- sumak:statement
CREATE TABLE "posts" ("id" integer PRIMARY KEY NOT NULL, "title" text NOT NULL, "body" text);
```

- A database that has all the replaced files gets a new history from the next `up`, and nothing runs. One that has only some of them is refused: apply the old files there first.
- A baseline holds what the schema says. A file you wrote or edited by hand stops the command; `--drop-manual` leaves its own statements out.
