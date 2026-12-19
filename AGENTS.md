# sumak

Type-safe SQL query builder with powerful SQL printers. Zero dependencies, tree-shakeable. Pure TypeScript, works everywhere.

> [!IMPORTANT]
> Keep `AGENTS.md` updated with project status.

## Architecture

7-layer pipeline: **Schema → Builder → AST → Before-hooks and rewrite rules → Plugins → Normalize (NbE) and all-rows check → Printer → SQL**

```
User Code
  │
  ├─ sumak({ dialect, schema })     ← DB type inferred from defineSchema()
  │
  ├─ db.selectFrom("users")       ← SelectBuilder, typed by schema and dialect
  │    .select("id", "name")       ← the output row holds only what was selected
  │    .where(({ users }) => ...)  ← callbacks get the scope; Expression<boolean> enforced
  │    .build()                    ← SelectNode (frozen AST)
  │
  ├─ db.compile(node)             ← Full pipeline:
  │    1. Lifecycle hooks (before)  ← sees the statement as built, not plugin predicates
  │    2. Rewrite rules             ← optimize: { rules }, none built in
  │    3. Plugin AST transforms     ← in the order listed
  │    4. Normalize (NbE)           ← exact: flatten AND/OR, drop TRUE conjuncts, int32 folding
  │    5. All-rows check            ← UPDATE / DELETE need their own WHERE or .allRows()
  │    6. Printer → SQL
  │    7. Lifecycle hooks (after)   ← final node and SQL
  │
  └─ { sql, params }              ← Parameterized output
```

## Project Structure

```
src/
  index.ts                  # Main entry: sumak(), defineSchema(), columns, expression helpers, plugin factories, errors, Driver types
  sumak.ts                  # sumak() factory + Sumak<S, D> class (extends SchemaRoot); compile() takes query and TCL nodes
  pg.ts mysql.ts sqlite.ts mssql.ts   # Sub-paths: the dialect factory, Dialect<D> and the SQL functions that exist on that database
  schema.ts                 # Sub-path sumak/schema: schema and column types
  ddl.ts                    # Sub-path sumak/ddl: DDL builders (tables, indexes, views, functions, triggers, policies, ...)
  migrate.ts                # Sub-path sumak/migrate: diffSchemas, planMigration, applyMigration, runPlan, readLiveSchema
  introspect.ts             # Sub-path sumak/introspect: introspect(), generateSchemaCode()
  otel.ts                   # Sub-path sumak/otel: createOtelListener
  security.ts               # unsafe-SQL warning hooks
  errors.ts                 # Custom error classes
  types.ts                  # Shared types (CompiledQuery, SQLDialect, ...)
  query/                    # The query layer the public API is built on
    select.ts insert.ts update.ts delete.ts merge.ts soft-delete.ts   # immutable builders typed by schema and dialect
    schema-root.ts write-root.ts   # db.selectFrom / insertInto / ..., db.fn, views
    scope.ts                # the alias-to-row scope every callback receives
    expression.ts           # the one Expression<T> class (eq, add, cast, at, over, ...)
    functions.ts functions-{portable,pg,mysql,sqlite,mssql}.ts   # SQL functions, defined once, exported per dialect
    sql.ts sources.ts       # sql template, sql.unsafe, values(), graphTable()
    gate.ts                 # Gate / Needs / In: a method a dialect lacks has a this-type error
  dialect/
    pg.ts mysql.ts sqlite.ts mssql.ts   # dialect factories
    features.ts             # FEATURES matrix, Supports<D, F>, supportsFeature, assertFeature, dialectsForFeature
    types.ts                # Dialect<D>
  schema/
    define-schema.ts        # defineSchema() + chained .views/.functions/.triggers/.rls/.policies; Schema<T, V, F>
    named-enum.ts           # namedEnum(name, values)
    column.ts               # column factories; nullable unless .notNull() / .primaryKey(); serial() is not a primary key
    table.ts typed-ddl.ts schema-types.ts type-utils.ts types.ts index.ts
  ast/                      # AST nodes (frozen), DDL and TCL nodes, walker (internal)
  builder/                  # DDL builders (builder/ddl/), compiled queries, runners, explain, graph table
  printer/                  # BasePrinter + per-dialect printers, DDL printer, TCL printer
  plugin/                   # Plugin factories (softDelete, audit, multiTenant, caslAuthz, ...), PluginManager, hooks, validate-targets.ts
                            #   row-scope.ts (shared filter for every table position), all-rows.ts (the WHERE check),
                            #   late-bound.ts (per-call tenant id and ability for compiled queries)
  casl/                     # ucast-to-ast, caslToSumakWhere
  driver/                   # Driver interface, execute, transaction (BEGIN / savepoint / pin)
                            #   scope.ts (one transaction, savepoint or pinned connection; FIFO lock for single-connection drivers)
                            #   lease.ts (a pooled connection: destroyed after a failed COMMIT/ROLLBACK or an abort mid-statement)
  drivers/                  # pg, mysql2, better-sqlite3, mssql adapters (sumak/drivers/*)
  migrate/                  # diff, runner, schema-objects/routines/policies, live readers per dialect
  introspect/               # catalog readers per dialect, generateSchemaCode
  cli/                      # sumak migrate / generate / introspect; defineConfig (sumak/cli)
  normalize/ optimize/      # exact NbE normalization; opt-in rewrite rules (createRule)
  ns/tx.ts                  # tx: TCL node factories (public)
  utils/                    # bind.ts (the parameter rule: plain values, sql.json, sql.array), integer.ts, json-path.ts, identifier.ts
test/
  helpers/nodes.ts          # hand-built select/insert/update/delete nodes for printer and plugin tests
  docs/readme-exports.test.ts   # every README import and called name must be exported or declared
  (mirrors src/: query, builder, printer, dialect, plugin, schema, migrate, introspect, cli, drivers, ...)
  integration/              # PGlite round trips; mysql.test.ts is env-gated (MYSQL_URL)
  parity/ fuzz/ security/   # cross-dialect cases, fast-check AST fuzzer, injection audit
  audit{3..24}-regressions.test.ts   # post-release regression pins
```

## Public API

The public API is the new core in `src/query`. Internals (AST factories, printer classes, DDL builder classes, normalize and optimize internals, plugin classes) are not exported. The breaking changes from 0.2.x are in [MIGRATION.md](./MIGRATION.md).

- `sumak({ dialect, schema, driver?, plugins?, hooks?, onQuery?, normalize?, optimize? })` (`optimize: { rules }`) returns `Sumak<S, D>`. `tables` is gone: the schema is `defineSchema({ tables, enums? })` with the chained `.views()`, `.functions()`, `.triggers()`, `.rls()` and `.policies()`.
- The dialect is in the type. `Dialect<D>` and `Supports<D, F>` gate statements (RETURNING, ON CONFLICT, MERGE, UPDATE ... FROM, ...) at compile time; functions a database lacks are not exported from its entry. Anything else that is unsupported throws `UnsupportedDialectFeatureError` at compile.
- Every callback gets the scope, a map of alias to row: `.where(({ users }) => users.id.eq(1))`. The null-extended side of an outer join is nullable; the output row holds only what was selected.
- One `Expression<T>` class carries the operators as methods. `and`, `or`, `not`, `exists`, `notExists`, `scalar`, `val`, `column`, `expr`, `sql` and `placeholder` are exported from `sumak`.
- Columns are nullable unless `.notNull()` or `.primaryKey()`. `serial()` is not a primary key. `.defaultTo` makes a column optional on insert; `generatedAlwaysAs` removes it from insert and update.
- UPDATE and DELETE (and `softDelete()` / `restore()`) need `.where()` or `.allRows()`. The check runs after the plugins: a WHERE that filters nothing counts as none, and predicates a plugin added do not count.
- A parameter is null, a boolean, a finite number, a bigint, a string, a valid `Date` or a `Uint8Array`. JSON is `sql.json()` or a json column, PostgreSQL arrays are `sql.array()`; anything else throws. `limit()`, `offset()` and frame offsets take non-negative safe integers.
- `.toSQL()` is the one way to SQL. `.many()`, `.one()`, `.first()`, `.exec()`, `.stream()` run it. `.toCompiled<P>()` and `db.prepared()` are the fast path.
- Plugins are factory functions: `softDelete`, `audit`, `multiTenant`, `queryLimit`, `optimisticLock`, `dataMasking`, `subjectType`, `caslAuthz`, `withSchema`, `camelCase`, `defaults`, `validators`, `normalizeStrings`, `debugLogger`. A plugin option that names a table the schema does not have throws at `sumak()` and `db.use()` (`validate-targets.ts`).
- Other exports: `tx` (TCL nodes), `createRule`, `TransactionClosedError`, `ConnectionClosedError`, `caslToSumakWhere`, the error classes, `findRawNodes` / `hasRawNodes` / `setUnsafeWarnHandler`, the Driver types, `AbortError`, `withSignal`, `MissingDriverError`, `UnexpectedRowCountError`, `FEATURES` / `supportsFeature` / `assertFeature` / `dialectsForFeature`, and the `Infer*Model` types.

### Sub-paths

`sumak`, `sumak/pg`, `sumak/mysql`, `sumak/sqlite`, `sumak/mssql` (dialect and its functions), `sumak/schema`, `sumak/ddl`, `sumak/migrate`, `sumak/introspect`, `sumak/otel`, `sumak/cli`, `sumak/drivers/pg`, `sumak/drivers/mysql2`, `sumak/drivers/better-sqlite3`, `sumak/drivers/mssql`.

DDL is not on the `Sumak` class: `ddl(db)`, `generateDDL(db, options?)` and `compileDDL(db, node)` come from `sumak/ddl`, and `db.compile(node)` takes query and TCL nodes only.

### Setup

```typescript
import { boolean, defineSchema, serial, sumak, text } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      active: boolean().notNull().defaultTo(true),
    },
  },
})

const db = sumak({ dialect: pgDialect(), schema })
```

### Queries

```typescript
db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.active.eq(true))
  .toSQL()
db.insertInto("users").values({ name: "Alice" }).returningAll().toSQL()
db.update("users")
  .set({ active: false })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
db.deleteFrom("users")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
```

### Transactions

```typescript
import { tx } from "sumak"

db.compile(tx.begin({ isolation: "SERIALIZABLE", readOnly: true }))
db.compile(tx.commit())
db.compile(tx.savepoint("sp1"))
await db.transaction(
  async (trx) => {
    /* trx is the same typed object on the connection; trx.transaction() is a savepoint */
  },
  { isolation: "SERIALIZABLE", signal },
)
await db.connection(async (conn) => {
  /* one connection, no transaction */
})
```

A driver is `connection: "single"` or implements `transaction()` (a pool also `pin()`); a pooled driver without `transaction()` is refused. Options reach the driver or the call throws. Inside the callback use its instance: on a single-connection driver the outer `db` waits for the transaction to end.

### Plugins

```typescript
import { softDelete, audit, multiTenant } from "sumak"

sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    softDelete({ tables: ["users"] }),
    audit({ tables: ["users"] }),
    multiTenant({ tables: ["users"], tenantId: () => ctx.id }),
  ],
})
```

### Row scoping

`multiTenant` and `caslAuthz` filter a listed table in every position it can occur (FROM, each JOIN, `UPDATE … FROM`, `DELETE … USING`, upsert `DO UPDATE`, MERGE source and branches, `INSERT … SELECT`) or compilation throws. Shared logic is in `src/plugin/row-scope.ts`. RIGHT/FULL/CROSS joins become a derived table `(SELECT * FROM t WHERE …) AS t`.

- `RowScopeError` (`plugin`, `table`, `reason`; extends `SecurityError`): no tenant id, another tenant's id written, the tenant column assigned in an upsert or MERGE update, `INSERT OR REPLACE`, `INSERT … SELECT *`, no column list, a RIGHT/FULL join after a listed `UPDATE … FROM` / `DELETE … USING` table, `ability()` returning nothing, or (MySQL upsert) an assignment before one the CASL update rule reads.
- A function `tenantId` is read on every call, also of a compiled query. A function `ability` makes a compiled query compile again at every call (`Binding.perCall` in `late-bound.ts`).
- `caslAuthz` follows CASL rule priority (a `cannot` subtracts from the `can` rules defined before it); an ability with no `can` rule for the action is forbidden.
- `multiTenant({ strict: true })` throws `CrossTenantJoinError` when a listed and an unlisted table meet in one SELECT, on either side; `.crossTenant({ reason })` opts out.
- A `defineSchema` view whose query reads a scoped table throws `RowScopeError` when selected or joined, unless the view is listed in `tables` (it needs the tenant column) or named in the plugin option `unscopedViews`.
- `softDelete` filters the same positions (every join, `UPDATE … FROM`, `DELETE … USING`, MERGE); a `deleteFrom()` of the table itself stays a hard delete.
- Not covered: raw SQL and graph-table sources.

### Hooks

```typescript
db.hook("select:before", (ctx) => {
  /* modify AST */
})
db.hook("query:after", (ctx) => {
  /* logging, metrics */
})
db.hook("result:transform", (rows) => {
  /* camelCase */
})
```

Order in `compile()`: `<verb>:before`, `query:before`, rewrite rules, plugins, normalize, all-rows check, printer, `query:after`. A before-hook never sees plugin predicates and cannot remove them.

### Schema as code

`defineSchema(...).views().functions().triggers().rls().policies()` describe the database as typed code: a view's rows and a function's arguments are typed, a function is called as `db.fn.<key>(args)`. `diffSchemas` / `planMigration` / `applyMigration` take a `Schema` or a plain tables record. Removing a view, function, trigger, policy or RLS entry is not gated by `allowDestructive`; `DROP TABLE` / `DROP COLUMN` / `DROP TYPE` are. Enums, functions, triggers, RLS and policies are PostgreSQL only. A plan is ordered (a table is dropped after the foreign keys that depend on it), named constraints are compared by body, `renames` entries that match nothing throw `MigrationRenameError`, and a NOT NULL column added without a default needs `backfill`. A failed step throws `MigrationStepError`. MySQL is never wrapped in BEGIN; on SQLite `--no-transaction` needs `--no-lock`. The CLI (`sumak migrate` / `generate` / `introspect`) reads the live database through `readLiveSchema()`, manages only the kinds the schema declares, needs `--allow-destructive` to drop live objects the schema lacks, and takes a `defineSchema()` value or a `sumak()` instance as `schema()`.

### DDL printing

SQL Server names unique, check and foreign-key constraints `<table>_<column>_key`, `_check` and `_fkey`. MySQL prints `serial` as `int AUTO_INCREMENT` and `bigserial` as `bigint AUTO_INCREMENT`, and a column-level `.references()` creates a named foreign key. An auto-increment column that is not a key throws on SQLite and MySQL.

## Build & Scripts

```bash
bun install            # package manager: bun 1.5 (bun.lock); TypeScript 7.1
bun run build          # tsdown (rolldown), unbundled ESM + .d.mts per src file
bun run dev            # vitest watch
bun run lint           # oxlint + oxfmt --check
bun run lint:fix       # oxlint --fix + oxfmt
bun run fmt            # oxfmt
bun run test           # lint && typecheck && vitest run
bun run typecheck      # tsc --noEmit
bun run release        # test && build && bumpp (tag push triggers npm publish in CI)
```

## Code Conventions

- **Pure ESM** — no CJS
- **Zero runtime dependencies** — everything bundled
- **TypeScript strict** — tsgo for typecheck
- **Formatter:** oxfmt (double quotes, no semicolons, sortImports)
- **Linter:** oxlint (unicorn, typescript, oxc plugins)
- **Tests:** vitest in `test/` directory, mirrors `src/` structure
- **Exports:** explicit in `src/index.ts`, no barrel re-exports
- **Commits:** semantic lowercase (`feat:`, `fix:`, `chore:`, `docs:`)
- **Issues:** reference in commits (`feat(#N):`)
- **No code without tests** — every function must have corresponding test coverage
- **AST-first design** — all queries are first built as AST nodes, then printed to SQL
- **Immutable builders** — each builder method returns a new instance
- **Frozen AST nodes** — Object.freeze on all factory outputs
- **Dialect-agnostic core** — printers handle dialect differences, not builders
- **Parameters by default** — never inline user values into SQL strings
- **Type nesting ≤ 5 levels** — keep IDE responsive (tsgo and tsc both have 100-depth limit)

## Testing

- **Framework:** vitest, in three projects (see `vitest.config.ts`): `unit` (shared module graph), `isolated` (files that touch globals, `process`, `vi` or node I/O, plus `bench/`) and `pglite` (files that boot PGlite, max 4 workers, runs last)
- **Where checks run:** in the PR's CI workflow, not on the dev server. Agents run only `bun run lint`
- **Project agents:** `.claude/agents/` holds `core-engineer` (src, test, bench) and `docs-engineer` (README, AGENTS.md, examples)
- **Location:** `test/` directory (mirrors `src/` structure)
- **Coverage:** `@vitest/coverage-v8`
- **Snapshot testing:** SQL output verified with inline assertions
- **Dialect testing:** every query tested against pg, mysql, sqlite printers
- **Type testing:** type-level assertions with `expectTypeOf`
- **Plugin testing:** each plugin tested in isolation and in combination
- **Hook testing:** lifecycle hooks tested with mock handlers
- **No code without tests** — PR must include tests for all new/changed code
- Run all: `bun run test`
- Run single: `bunx vitest run test/<path>.test.ts`
- **Current:** 329 test files (`find test -name "*.test.ts"`); test count not re-measured, CI reports it
