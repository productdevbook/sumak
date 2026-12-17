# Migrating tests from the old API to the new core

Tests that have not been migrated import from `test/legacy.ts` (the old `sumak()`, builders and helpers, backed by `src/legacy/`).
Parity tests that use the old helper import `test/helpers/parity-legacy.ts`. When a file no longer imports either, it is migrated.
`test/legacy-isolation.test.ts` keeps `src/legacy` out of every public entry.

## Old form to new form

| Old                                                            | New                                                                                                                                       |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `sumak({ dialect, tables })`                                   | `sumak({ dialect, schema: defineSchema({ tables }) })`                                                                                    |
| `import { pgDialect } from "sumak"`                            | `import { pgDialect } from "sumak/pg"` (or `src/dialect/pg.ts` in tests)                                                                  |
| `.where(({ id }) => id.eq(1))` (column proxy)                  | `.where(({ users }) => users.id.eq(1))` (callback gets a scope keyed by table or alias)                                                   |
| `.compile(db.printer())`, `db.compile(node)` for queries       | `.toSQL()`; `db.compile(node)` stays for DDL, TCL and prebuilt nodes                                                                      |
| `.build()` then `db.compile(node)`                             | `.toSQL()` or `.build()` for the frozen AST                                                                                               |
| `db.selectCount(...)`                                          | `.select({ n: count() })` with a function from the dialect entry                                                                          |
| `db.selectFromSubquery(sub, alias)`                            | `sub.as(alias)` passed to `selectFrom`                                                                                                    |
| `db.selectFromValues(...)`                                     | `db.values(...)`                                                                                                                          |
| `db.selectFromGraph(...)`                                      | `db.graphTable(name)`                                                                                                                     |
| `db.mergeInto(target, { source, on })`                         | `db.mergeInto(target)` with the `MergeTarget` chain                                                                                       |
| `ScopedSumak` / `db.withSchema("x")` typed as a separate class | `withSchema` returns the same `Sumak<S, D>`                                                                                               |
| `ns` objects `win`, `str`, `num`, `arr`, `op`, `ast`           | functions exported from the dialect entry; AST factories from `src/ast/*` in tests                                                        |
| plugin option naming a missing table                           | throws at `sumak()` (and at `db.use()`) with `Plugin "<name>" names the table "x", which is not in the schema.`                           |
| `db.schema`, `db.compileDDL(node)`, `db.generateDDL(options)`  | `ddl(db)`, `compileDDL(db, node)`, `generateDDL(db, options)` from `sumak/ddl`; `db.compile(node)` takes query and transaction nodes only |
| `new Sumak(...)` positional constructor                        | only `sumak(config)`                                                                                                                      |
| CLI `schema: () => ({ tables })`                               | `schema: () => defineSchema({ tables })` or a `sumak()` instance                                                                          |
| `{ tables }` as migration/diff input                           | still accepted by `diffSchemas`/`planMigration`; the CLI wants a `Schema`                                                                 |

Other renames: the declared schema is `db.definition`, the DDL builders are `ddl(db)` from `sumak/ddl`, raw SQL templates run through `db.raw``...``,
hooks can be given as `sumak({ hooks })`, and `db.use(...plugins)` forks hooks so the original instance is untouched.

## No one-to-one replacement

- `Col` proxies and `col("x")` strings with no table: the new scope needs the table or alias, so a test about unqualified column resolution has to say which table it means.
- Untyped builders (`SelectBuilder` over `any`): the new builders are typed by the schema; tests that built nodes from arbitrary strings should use `src/ast` factories or `sql`.
- `compile(printer)` with a custom printer: gone; print through the dialect or construct the printer class directly in `test/printer`.
- A plugin test that relied on a misspelled table silently matching nothing now has to expect the construction error.
- `generateDDL(db)` covers tables and indexes only (as before); enums, views and functions go through `compileDDL(db, node)` of `schema.objects`.

## Is the old test still meaningful?

Keep it when it pins SQL output, a plugin rule, a printer detail or a driver contract: rewrite only how the query is built and assert the same SQL.
Drop or rewrite it when it only checks that an old convenience method exists, that a proxy returns a `Col`, or that two old entry points agree.
Never relax the SQL assertion to make a migration pass: a SQL difference is either a bug in the new core or an intended change, and the second goes in the commit message.
Verify a migrated file with `tsc --noEmit` (types) and a throwaway script that prints the SQL from the old and new form side by side.
