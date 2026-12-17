# sumak

Type-safe SQL query builder with powerful SQL printers. Zero dependencies, tree-shakeable. Pure TypeScript, works everywhere.

> [!IMPORTANT]
> Keep `AGENTS.md` updated with project status.

## Architecture

7-layer pipeline: **Schema → Builder → AST → Plugin/Hook → Normalize (NbE) → Optimize (rewrite rules) → Printer → SQL**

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
  │    1. Plugin AST transforms
  │    2. Lifecycle hooks (before)
  │    3. Normalize (NbE)           ← Predicate simplification, constant folding
  │    4. Optimize (rewrite rules)  ← Predicate pushdown, subquery flattening
  │    5. Printer → SQL
  │    6. Plugin query transforms
  │    7. Lifecycle hooks (after)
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
  ast/                      # AST nodes (frozen), DDL and TCL nodes, visitor, transformer (internal)
  builder/                  # Older builders kept for the AST layer, DDL builders (builder/ddl/), compiled queries, runners
  printer/                  # BasePrinter + per-dialect printers, DDL printer, TCL printer, formatter
  plugin/                   # Plugin factories (softDelete, audit, multiTenant, caslAuthz, ...), PluginManager, hooks, row-scope.ts, validate-targets.ts
  casl/                     # ucast-to-ast, caslToSumakWhere
  driver/                   # Driver interface, execute, transaction
  drivers/                  # pg, mysql2, better-sqlite3, mssql adapters (sumak/drivers/*)
  migrate/                  # diff, runner, schema-objects/routines/policies, live readers per dialect
  introspect/               # catalog readers per dialect, generateSchemaCode
  cli/                      # sumak migrate / generate / introspect; defineConfig (sumak/cli)
  normalize/ optimize/      # NbE normalization and rewrite rules
  ns/                       # internal namespaces (ast, win, str, num, arr, op); only tx is public
  legacy/                   # the old core, reachable only from test/legacy.ts; kept out of every public entry
  utils/
test/
  legacy.ts                 # old API for tests not yet migrated; MIGRATION-NOTES.md lists the forms
  docs/readme-exports.test.ts   # every README import and called name must be exported or declared
  (mirrors src/: query, builder, printer, dialect, plugin, schema, migrate, introspect, cli, drivers, ...)
  integration/              # PGlite round trips; mysql.test.ts is env-gated (MYSQL_URL)
  parity/ fuzz/ security/   # cross-dialect cases, fast-check AST fuzzer, injection audit
  audit{3..24}-regressions.test.ts   # post-release regression pins
```

## Public API

The public API is the new core in `src/query`. Internals (AST factories, visitor, document algebra, printer classes, DDL builder classes, normalize and optimize internals, plugin classes, the old core) are not exported. The breaking changes from 0.2.x are in [MIGRATION.md](./MIGRATION.md).

- `sumak({ dialect, schema, driver?, plugins?, hooks?, onQuery?, normalize?, optimizeQueries?, rules? })` returns `Sumak<S, D>`. `tables` is gone: the schema is `defineSchema({ tables, enums? })` with the chained `.views()`, `.functions()`, `.triggers()`, `.rls()` and `.policies()`.
- The dialect is in the type. `Dialect<D>` and `Supports<D, F>` gate statements (RETURNING, ON CONFLICT, MERGE, UPDATE ... FROM, ...) at compile time; functions a database lacks are not exported from its entry. Anything else that is unsupported throws `UnsupportedDialectFeatureError` at compile.
- Every callback gets the scope, a map of alias to row: `.where(({ users }) => users.id.eq(1))`. The null-extended side of an outer join is nullable; the output row holds only what was selected.
- One `Expression<T>` class carries the operators as methods. `and`, `or`, `not`, `exists`, `notExists`, `scalar`, `val`, `column`, `expr`, `sql` and `placeholder` are exported from `sumak`.
- Columns are nullable unless `.notNull()` or `.primaryKey()`. `serial()` is not a primary key. `.defaultTo` makes a column optional on insert; `generatedAlwaysAs` removes it from insert and update.
- UPDATE and DELETE need `.where()` or `.allRows()`.
- `.toSQL()` is the one way to SQL. `.many()`, `.one()`, `.first()`, `.exec()`, `.stream()` run it. `.toCompiled<P>()` and `db.prepared()` are the fast path.
- Plugins are factory functions: `softDelete`, `audit`, `multiTenant`, `queryLimit`, `optimisticLock`, `dataMasking`, `subjectType`, `caslAuthz`, `withSchema`, `camelCase`, `defaults`, `validators`, `normalizeStrings`, `debugLogger`. A plugin option that names a table the schema does not have throws at `sumak()` and `db.use()` (`validate-targets.ts`).
- Other exports: `tx` (TCL nodes), `createRule`, `caslToSumakWhere`, the error classes, `findRawNodes` / `hasRawNodes` / `setUnsafeWarnHandler`, the Driver types, `AbortError`, `withSignal`, `MissingDriverError`, `UnexpectedRowCountError`, `FEATURES` / `supportsFeature` / `assertFeature` / `dialectsForFeature`, and the `Infer*Model` types.

### Sub-paths

`sumak`, `sumak/pg`, `sumak/mysql`, `sumak/sqlite`, `sumak/mssql` (dialect and its functions), `sumak/schema`, `sumak/ddl`, `sumak/migrate`, `sumak/introspect`, `sumak/otel`, `sumak/cli`, `sumak/drivers/pg`, `sumak/drivers/mysql2`, `sumak/drivers/better-sqlite3`, `sumak/drivers/mssql`.

DDL is moving off the `Sumak` class: `ddl(db)`, `generateDDL(db, options?)` and `compileDDL(db, node)` from `sumak/ddl` replace `db.schema`, `db.generateDDL()` and `db.compileDDL()`, and `db.compile(node)` takes query and TCL nodes only. The README and MIGRATION.md document the new form; until that change lands, `test/docs/readme-exports.test.ts` fails on those three imports.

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
await db.transaction(async (trx) => {
  /* trx is the same typed object on the connection */
})
```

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

### Row scoping (#221)

`multiTenant` and `caslAuthz` filter a listed table in every position it can occur (FROM, each JOIN, `UPDATE … FROM`, `DELETE … USING`, upsert `DO UPDATE`, MERGE source and branches, `INSERT … SELECT`) or compilation throws. Shared logic is in `src/plugin/row-scope.ts`. RIGHT/FULL/CROSS joins become a derived table `(SELECT * FROM t WHERE …) AS t`.

- `RowScopeError` (`plugin`, `table`, `reason`; extends `SecurityError`): another tenant's id written, `INSERT OR REPLACE`, `INSERT … SELECT *`, no column list, or a RIGHT/FULL join after a listed `UPDATE … FROM` / `DELETE … USING` table.
- `multiTenant({ strict: true })` throws `CrossTenantJoinError` when a listed and an unlisted table meet in one SELECT, on either side; `.crossTenant({ reason })` opts out.
- A `defineSchema` view whose query reads a scoped table throws `RowScopeError` when selected or joined, unless the view is listed in `tables` (it needs the tenant column) or named in the plugin option `unscopedViews`. (`unscopedViews` is part of the pending change; see core-engineer's PR.)
- Not covered: raw SQL, graph-table sources, `softDelete` on `UPDATE … FROM` (and on outer joins).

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

### Schema as code (#91)

`defineSchema(...).views().functions().triggers().rls().policies()` describe the database as typed code: a view's rows and a function's arguments are typed, a function is called as `db.fn.<key>(args)`. `diffSchemas` / `planMigration` / `applyMigration` take a `Schema` or a plain tables record. Removing a view, function, trigger, policy or RLS entry is not gated by `allowDestructive`; `DROP TABLE` / `DROP COLUMN` / `DROP TYPE` are. Enums, functions, triggers, RLS and policies are PostgreSQL only. The CLI (`sumak migrate` / `generate` / `introspect`) reads the live database through `readLiveSchema()`, manages only the kinds the schema declares, needs `--allow-destructive` to drop live objects the schema lacks, and takes a `defineSchema()` value or a `sumak()` instance as `schema()`.

### DDL printing

SQL Server names unique, check and foreign-key constraints `<table>_<column>_key`, `_check` and `_fkey`. MySQL prints `serial` as `int AUTO_INCREMENT` and `bigserial` as `bigint AUTO_INCREMENT`, and a column-level `.references()` creates a named foreign key. An auto-increment column that is not a key throws on SQLite and MySQL.

## Build & Scripts

```bash
bun install            # package manager: bun (bun.lock)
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
