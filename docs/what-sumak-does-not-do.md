# What sumak does not do

Read this before you choose sumak. Every item links to the test or the benchmark that shows it, and `test/docs/limits.test.ts` fails when an item has no such link.

## It is not an ORM

- **No entities.** A row is a plain object: there is nothing to save, no change tracking and no lazy loading. [a row is a plain object that is read again by every call](../test/docs/limits.test.ts)
- **No nested writes.** `relations` are for reading. `insertInto()` writes one table, and a key that is not a column of it throws. [an insert writes one table](../test/docs/limits.test.ts)
- **No cache.** The same query twice is two statements. [a row is a plain object that is read again by every call](../test/docs/limits.test.ts)
- **No retry of a statement.** A failed one is sent once; `retry` is an option of `db.transaction()`. [a failed statement is not sent again](../test/docs/limits.test.ts). The one exception is a compiled query on `pg` whose prepared plan no longer fits a changed table. [outside a transaction is dropped and the statement sent again, once](../test/drivers/pg-named.test.ts)
- **No check of rows at run time,** unless you ask for it with `.validateWith()`. The types come from your schema. Text in a column that you declared as `integer()` comes back as text; only a column that sumak has to convert, such as a timestamp, throws. [a row that does not fit the schema is returned as it is](../test/docs/limits.test.ts)

## What a database lacks is not imitated everywhere

- MySQL has no `RETURNING`, and sumak sends no second query for it. `.exec()` returns `insertId` there. [RETURNING / OUTPUT does not compile on MySQL](../test/query/write-gates.test.ts), [mysql2 reports the OK packet's insertId](../test/query/insert-id.test.ts)
- `mergeInto()` works on PostgreSQL and SQL Server only. [MERGE is rejected on MySQL and SQLite](../test/audit17-regressions.test.ts)
- D1 and Neon over HTTP have no interactive transactions; `db.batch()` is what is atomic there. [a transaction, and names db.batch() instead](../test/drivers/neon-http.test.ts), [what d1Driver refuses at the call](../test/drivers/d1.test.ts)
- Some clients cannot stop a statement that runs, so a time limit on one is refused. [timeoutMs is refused on a statement](../test/drivers/libsql.test.ts)

The [dialect matrix](./dialect-matrix.md) has every feature for every database.

## Plugins see the statement you built, not your SQL text

- `multiTenant`, `caslAuthz` and `softDelete` add no filter to `db.raw`. [raw SQL is sent without the filter of a plugin](../test/docs/limits.test.ts)
- They add none to a graph table either. [a graph table has no filter of a plugin](../test/docs/limits.test.ts)
- `caslAuthz` does not check the rows of an INSERT or of `copyInto()`. [a plain INSERT is untouched, as documented](../test/plugin/casl-isolation.test.ts), [is not checked by caslAuthz, which checks no INSERT](../test/query/copy-into.test.ts)
- `softDelete` does not turn `deleteFrom()` into an UPDATE; call `db.softDelete()`. [DELETE is NOT rewritten — hard delete stays hard](../test/plugin/soft-delete.test.ts)
- A hook is called for the whole statement, not for its subqueries, so it is no place for a tenant filter. [a hook is not called for a subquery](../test/docs/limits.test.ts)

## Migrations go forward

- There is no down migration. Change the schema back and generate the next file. [reports an unknown command before its flags](../test/cli/args.test.ts)
- A rename is not guessed: the command stops until you say which column it was. [stops generate, which writes nothing](../test/cli/migrate-renames.test.ts)
- A migration on MySQL and MariaDB is not atomic, because the server commits every DDL statement. The error says what stays applied. [on mysql sends no BEGIN or COMMIT and reports what stays applied](../test/migrate/runner.test.ts)

## It is not always the fastest

- Building a statement and printing it takes time in every query builder, and other libraries can need less of it than sumak. The current comparison with Kysely and Drizzle is in the latest run of [the benchmark workflow](https://github.com/productdevbook/sumak/actions/workflows/bench.yml). [How it is measured, and how to run it](../bench/README.md)
- A query built for each request pays that cost each time. [`.toCompiled()`](./compiled-queries.md) pays it once. [the benchmark of the two paths](../bench/prepared.bench.ts)

## When something else fits better

If you want objects that know their table and save themselves, use an ORM that has them. If your database is none of the five that sumak prints for, look at Kysely, whose `Dialect` interface is open to other packages. If you want a data browser next to your schema, drizzle-kit has one, `drizzle-kit studio`, and sumak has none.

Coming from one of them? See [Coming from Drizzle](./coming-from-drizzle.md) and [Coming from Kysely](./coming-from-kysely.md).
