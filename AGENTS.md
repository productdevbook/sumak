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

The tree below is generated from `git ls-files src`: `bun run agents:tree` rewrites it, and `bun run agents:check` (a CI step) fails when it is stale or when a path named in backticks in this file does not exist.

<!-- tree:start -->

```
src/
  ddl.ts errors.ts index.ts introspect.ts migrate.ts mssql.ts mysql.ts otel.ts pg.ts problem.ts
  replicas.ts security.ts sql.ts sqlite.ts sumak.ts testing.ts types.ts validate.ts
src/ast/
  ddl-nodes.ts expression.ts function-nodes.ts graph-nodes.ts group-values.ts hints.ts injected.ts
  mssql-action.ts nodes.ts output-name.ts parameterless.ts role-nodes.ts same-expression.ts
  tcl-nodes.ts typed-expression.ts walker.ts
src/builder/
  compiled.ts explain.ts graph-table.ts runners.ts
src/builder/ddl/
  alter-sequence.ts alter-table.ts copy.ts create-index.ts create-sequence.ts create-table.ts
  create-view.ts custom-types.ts db.ts drop.ts extension.ts function.ts lock-table.ts maintenance.ts
  plpgsql.ts policy.ts pubsub.ts schema-builder.ts schema.ts trigger.ts truncate.ts
src/casl/
  ucast-to-ast.ts where.ts
src/cli/
  args.ts clients.ts config.ts context.ts errors.ts help.ts index.ts init-files.ts io.ts
  load-config.ts main.ts migration-files.ts node-globals.d.ts output.ts package-json.ts secrets.ts
src/cli/commands/
  baseline.ts check.ts consent.ts doctor.ts generate.ts init.ts introspect.ts live.ts migrate.ts
  plan-summary.ts renames.ts run-options.ts sql.ts squash.ts verify.ts
src/dialect/
  capabilities.ts feature-defs.ts feature-names.ts features.ts make.ts mssql.ts mysql.ts pg.ts
  refused.ts sqlite.ts types.ts version.ts
src/driver/
  batch.ts callbacks.ts capabilities.ts close.ts controlled.ts error-readers.ts execute.ts
  insert-id.ts lease.ts limit.ts listen.ts listeners.ts log.ts native-error.ts redact.ts
  result-plan.ts result-sources.ts retry.ts row-validation.ts scope.ts settings.ts statement.ts
  transaction.ts types.ts wrap-error.ts
src/drivers/
  aws-data-api.ts better-sqlite3.ts buffer.ts bun-sql.ts bun-sqlite.ts d1.ts data-api-values.ts
  init.ts lend.ts libsql.ts listen.ts mssql-stream.ts mssql.ts mysql2-stream.ts mysql2.ts
  neon-http.ts node-sqlite.ts pg-copy.ts pg-named.ts pg-read.ts pg-stream.ts pg-text.ts pg.ts
  pglite.ts postgres-js.ts ready.ts sqlite-values.ts sqlite.ts
src/introspect/
  filter.ts fts5.ts generate.ts index.ts keys.ts mssql.ts mysql.ts own-type.ts parens.ts
  pg-namespaces.ts pg-objects.ts pg-partitions.ts pg-roles.ts pg-sequences.ts pg.ts sqlite-sql.ts
  sqlite.ts triggers.ts types.ts
src/migrate/
  constraints.ts data-checks.ts db.ts diff-fts5.ts diff.ts file-errors.ts file-rebuild.ts files.ts
  history-table.ts history.ts lift-keys.ts lint.ts live-differences.ts live-mssql.ts live-mysql.ts
  live-pg.ts live-shared.ts live-sql.ts live-sqlite.ts live-tables.ts live-triggers.ts live.ts
  lock.ts lower.ts migrator.ts online.ts partitions.ts plan-changes.ts rebuild-sqlite.ts renames.ts
  run-rebuild.ts runner.ts schema-namespaces.ts schema-objects.ts schema-policies.ts schema-roles.ts
  schema-routines.ts snapshot-file.ts snapshot.ts split-sql.ts sqlite-text.ts
src/normalize/
  expression.ts index.ts query.ts types.ts
src/ns/
  tx.ts
src/optimize/
  index.ts optimizer.ts rules.ts types.ts
src/plugin/
  all-rows.ts audit-timestamp.ts bind.ts casl.ts data-masking.ts debug-logger.ts defaults.ts
  factories.ts hooks.ts late-bound.ts multi-tenant.ts normalize-strings.ts optimistic-lock.ts
  plugin-manager.ts query-limit.ts result-context.ts row-scope.ts soft-delete-tag.ts soft-delete.ts
  structural.ts subject-type.ts table-key.ts types.ts validate-targets.ts validators.ts
  with-schema.ts
src/printer/
  aggregate-filter.ts base.ts cast-types.ts copy.ts ddl-fts5.ts ddl-functions.ts ddl-maintenance.ts
  ddl-partitions.ts ddl-policies.ts ddl-roles.ts ddl-sequences.ts ddl-triggers.ts ddl-types.ts
  ddl.ts debug-literal.ts distinct-on.ts dml-sources.ts excluded.ts function-tables.ts integers.ts
  json-from.ts like-insensitive.ts lock-hints.ts merging.ts mssql.ts mysql-group.ts mysql.ts
  openjson.ts order-nulls.ts pg-value-types.ts pg.ts ranked-select.ts repeatable.ts row-count.ts
  row-values.ts search.ts set-operation.ts sqlite.ts tcl.ts types.ts
src/query/
  batch-item.ts catalog-refs.ts context.ts copy-into.ts count-query.ts cte.ts delete.ts
  derived-table.ts draft.ts expression.ts freeze.ts function-results.ts functions-mssql.ts
  functions-mysql.ts functions-pg.ts functions-portable.ts functions-sqlite.ts functions.ts gate.ts
  insert-many.ts insert.ts json-from.ts json-queries.ts json-shape.ts known-columns.ts map-names.ts
  merge.ts output-tags.ts page.ts param-codecs.ts ranges.ts raw.ts relation-filters.ts row-count.ts
  row-types.ts rule-call.ts schema-root.ts scope-resolve.ts scope.ts select.ts soft-delete.ts
  sources.ts spatial.ts sql.ts statement-cache.ts statement-key.ts table-functions.ts trigram.ts
  unnest.ts unqualify.ts update.ts where-eq.ts with-relations.ts write-root.ts write.ts
src/schema/
  array-type.ts catalog.ts codec.ts column.ts computed-map.ts computed.ts define-schema.ts
  dialect-types.ts fts5-sync.ts fts5.ts index.ts name-map.ts named-enum.ts object-keys.ts
  param-type.ts partitions.ts pg-types.ts range.ts relations.ts role.ts row-check.ts schema-types.ts
  sequence.ts spatial.ts standard-schema.ts table-checks.ts table-key.ts table.ts trigger-body.ts
  typed-ddl.ts types.ts
src/sql/
  cache.ts certain.ts compiler.ts describe.ts dialects.ts emit-types.ts engine.ts file.ts framing.ts
  js-module.ts load-schema.ts locate.ts mapper.ts node-globals.d.ts open-project.ts outline.ts
  parse.ts plugin.ts preload.ts problem.ts project.ts register.ts schema-info.ts
  schema-module-worker.ts schema-module.ts schema-worker.ts server.ts source.ts sql-schema.ts
  tokenize.ts tsconfig.ts
src/sql/mssql/
  connect.ts index.ts one-statement.ts types.ts
src/sql/mysql/
  index.ts returning.ts types.ts
src/sql/pg/
  columns.ts index.ts node-tree.ts nullability.ts pglite.ts types.ts
src/sql/sqlite/
  index.ts
src/testing/
  assert.ts cases.ts counting.ts database.ts test-db.ts
src/utils/
  array-element.ts bind.ts collation.ts constraint-name.ts deferrable.ts edit-distance.ts globs.ts
  identifier.ts integer.ts json-aggregate.ts json-element.ts json-path.ts json-text.ts like.ts
  limits.ts nested-statement.ts param.ts quote.ts raw-sentinel.ts security.ts sql-text.ts suggest.ts
  table-ref.ts utf8.ts
```

<!-- tree:end -->

What the directories hold:

- `src/index.ts`: the main entry: `sumak()`, `defineSchema()`, columns, expression helpers, plugin factories, errors, Driver types.
- `src/sumak.ts`: the `sumak()` factory and the `Sumak<S, D>` class (extends `SchemaRoot`); `compile()` takes query and TCL nodes.
- `src/pg.ts`, `src/mysql.ts`, `src/sqlite.ts`, `src/mssql.ts`: sub-paths with the dialect factory, `Dialect<D>` and the SQL functions that exist on that database.
- `src/ddl.ts`, `src/migrate.ts`, `src/introspect.ts`, `src/otel.ts`, `src/validate.ts`, `src/testing.ts`: the sub-paths `sumak/ddl`, `sumak/migrate`, `sumak/introspect`, `sumak/otel`, `sumak/validate` and `sumak/testing`.
- `src/security.ts`, `src/errors.ts`, `src/types.ts`: unsafe-SQL warning hooks, the error classes, shared types.
- `src/query/`: the query layer the public API is built on: the immutable builders (`select.ts`, `insert.ts`, `update.ts`, `delete.ts`, `merge.ts`, `soft-delete.ts`), `schema-root.ts` and `write-root.ts` (`db.selectFrom`, `insertInto`, `db.fn`, views), `map-names.ts` (keys to database names, right before the printer), `scope.ts` (the alias-to-row scope every callback receives), `expression.ts` (the one `Expression<T>` class), `functions.ts` and `functions-<dialect>.ts` (SQL functions, defined once, exported per dialect), `sql.ts` and `sources.ts` (the `sql` template, `sql.unsafe`, `values()`, `graphTable()`), `gate.ts` (a method a dialect lacks has a this-type error).
- `src/dialect/`: the dialect factories (`pgDialect({ version })`, `mysqlDialect({ flavor, version })`, `sqliteDialect({ version })`, `mssqlDialect({ version })`), `version.ts` (the oldest supported release, the default: PostgreSQL 15, MySQL 8.4, MariaDB 10.11, SQLite 3.45, SQL Server 2019), `capabilities.ts` (the limits, read by `src/utils/limits.ts`), `features.ts` (the FEATURES matrix with `since` per engine, `Supports<D, F>`, `supportsFeature`, `assertFeature`, `dialectsForFeature`) and `types.ts` (`Dialect<D>`: `name`, `flavor`, `engine`, `version`, `versionGiven`, `capabilities`, `transactionalDdl`, `supports(feature)`). MariaDB is `mysqlDialect({ flavor: "mariadb" })`: `name` stays `"mysql"`, `engine` is `"mariadb"`.
- `src/schema/`: `define-schema.ts` (`defineSchema()` with `casing`, `schemas`, `sequences`, `roles`, `grants` and the chained `.views/.functions/.triggers/.rls/.policies`), `name-map.ts` (key to database name), `table-key.ts` (`"namespace.name"`), `catalog.ts` (a table in another database), `sequence.ts`, `role.ts`, `named-enum.ts`, `column.ts` (column factories: nullable unless `.notNull()` or `.primaryKey()`; `serial()` is not a primary key; identity, `$defaultFn`, `$onUpdate`, `oneOf`), `fts5.ts` (SQLite FTS5 tables; `bindLater` in `table.ts` keeps their checks out of an app without one), `pg-types.ts` and `dialect-types.ts` (the type factories of `sumak/pg`, `sumak/mysql`, `sumak/sqlite`, `sumak/mssql`).
- `src/ast/`: AST nodes (frozen), DDL and TCL nodes, the walker (internal).
- `src/builder/`: DDL builders (`src/builder/ddl/`), compiled queries, runners, explain, graph table.
- `src/printer/`: `BasePrinter`, the per-dialect printers, the DDL printer, the TCL printer.
- `src/plugin/`: plugin factories (`softDelete`, `audit`, `multiTenant`, `caslAuthz`, ...), `PluginManager`, hooks, `validate-targets.ts`, `row-scope.ts` (the shared filter for every table position), `all-rows.ts` (the WHERE check), `late-bound.ts` (per-call tenant id and ability for compiled queries), `table-key.ts` (a plugin names a table by its schema key, `"billing.invoices"` included).
- `src/casl/`: `ucast-to-ast.ts` and `caslToSumakWhere`.
- `src/driver/`: the Driver interface, `execute.ts`, `transaction.ts` (BEGIN, savepoint, pin), `scope.ts` (one transaction, savepoint or pinned connection; a FIFO lock for single-connection drivers), `capabilities.ts` (checks a driver at `sumak()` and refuses what it cannot do), `limit.ts` (the clock of `timeoutMs`), `native-error.ts` (kind, code and names of a client's error, per dialect), `wrap-error.ts` (`DbError`, timeouts and the caller's stack), `statement.ts` (what an event says about its statement), `redact.ts` (how parameters and errors print), `lease.ts` (one connection: its statements in flight, their cancels, and whether a pooled one is destroyed).
- `src/drivers/`: the pg, mysql2, better-sqlite3, node-sqlite, bun-sql, bun-sqlite, d1, libsql, mssql, neon-http, aws-data-api, pglite and postgres-js adapters (`sumak/drivers/*`), each typed structurally and importing no client; `sqlite.ts` is the part the synchronous SQLite ones share, `sqlite-values.ts` what every SQLite one does with parameters, integers and row counts, `data-api-values.ts` the parameter and result format of the RDS Data API (its driver declares `castParams`: `param-codecs.ts` then casts each parameter that meets a column to the type of that column).
- `src/testing/`: the cases of `driverContract()`: `cases.ts` (each case, and what replaces it when the capabilities rule it out), `database.ts` (the `sumak_conf_*` tables), `counting.ts` (proves that a refused call sent nothing), `assert.ts`; and `test-db.ts` (`testDb()`: an instance with its schema created, `testTransaction()`: a transaction rolled back after a test). It imports no test runner and no client. What each does on an abort, a timeout, a failed ROLLBACK and a broken-off stream is in `docs/runtime-guarantees.md`.
- `src/migrate/`: diff, runner, schema objects, routines, policies, live readers per dialect; `migrator.ts` (`createMigrator`: applies migration files), `files.ts` and `split-sql.ts` (file names, checksums, headers and statements), `history.ts` (the table `sumak_migrations`), `snapshot.ts` (`serializeSchema`), `lint.ts` (`lintPlan`), `online.ts` (`safe` and `CONCURRENTLY`), `data-checks.ts` (rows a step would fail on).
- `src/introspect/`: catalog readers per dialect, `generateSchemaCode`.
- `src/cli/`: `sumak migrate <subcommand>`, `sumak introspect`, `sumak sql check|types|build` and `defineConfig` (`sumak/cli`).
- `src/normalize/`, `src/optimize/`: exact NbE normalization; opt-in rewrite rules (`createRule`).
- `src/ns/tx.ts`: `tx`, the TCL node factories (public).
- `src/utils/`: `bind.ts` (the parameter rule: plain values, `sql.json`, `sql.array`), `limits.ts` (parameter, row and name limits, checked at compile), `like.ts` (`escapeLike`), `integer.ts`, `json-path.ts`, `identifier.ts`.
- `test/` mirrors `src/`. `test/helpers/nodes.ts` holds hand-built select/insert/update/delete nodes for printer and plugin tests; `test/docs/` checks the documentation: the imports and called names of README and `docs/` exist (`readme-exports.test.ts`), the generated pages are current, no link is dead, README stays under 250 lines, and every item of `docs/what-sumak-does-not-do.md` links to a test or a benchmark (`limits.test.ts`); `test/integration/` runs PGlite round trips (`mysql.test.ts` is gated on `MYSQL_URL`), and `test/integration/dockerized/` runs against live servers in CI; `test/parity/`, `test/fuzz/` and `test/security/` hold the cross-dialect cases, the fast-check AST fuzzer and the injection audit.
- `scripts/`: `api-report.ts` (the API report in `api/`), `error-table.ts`, `docs-reference.ts` (writes `docs/dialect-matrix.md`, `docs/import-map.md` and the tables in `docs/errors.md`, `docs/drivers.md` and `docs/data-types.md`; run it after `bun run api`), `docs-site.ts` (checks the built site: every page is there and in `llms.txt` and `llms-full.txt`, nothing loads from another host), `jsdoc-check.ts` (type-checks every `ts` fence in the JSDoc of `src/`), `docs-check.ts` and `docs-snippets.ts` (type-check every `ts` fence of README, MIGRATION and `docs/`, and compare its SQL comments with what sumak prints; hidden set-up is in `<!-- docs:... -->` comments, see CONTRIBUTING.md), `agents-tree.ts` (this file's tree), `size.ts` (gzipped bundle per dialect against `bench/size.json`), `smoke/` (what a project that installs the tarball does, one cell per runtime), `examples/` (copies an example out of the repository, installs the tarball, type-checks it and asks its server for one page), `codemod/` (rewrites the 0.3 fixture and the examples of the tag v0.3.0 with the packed codemod and type-checks them against the tarball; the CI job `codemod`). `bench/types/` measures type instantiations against `bench/types/baseline.json`. `bench/measure.ts` times sumak of two commits, kysely and drizzle against each other, one process for each per round; `bench/README.md` says how to read it.
- `packages/codemod/`: the npm package `sumak-codemod`, with its own dependency (`@babel/parser`, a devDependency of the root for the tests, with the same range); it is not in the sumak tarball. `packages/codemod/src/transforms/` has one file per rewrite, `packages/codemod/src/findings.ts` what is only reported, `packages/codemod/src/headings.ts` the headings of MIGRATION.md it links to (rename one there and change it here), `fixtures/` the 0.3 project of CI and the manual edits as patches. Its tests are in `test/codemod/`. `release.yml` publishes it after sumak when npm does not have its version: raise the version in its `package.json` to release a change.

- `docs/`: the documentation, one Markdown page per subject; README holds the install, the quick start and an index that keeps the anchors README had. `docs/.vitepress/` is the VitePress site, with its own `docs/package.json` and lockfile: `sidebar.ts` lists every page, `markdown.ts` gives headings the ids GitHub gives them and drops the hidden comments, and `vitepress-plugin-llms` writes `llms.txt`, `llms-full.txt` and a Markdown copy of each page. `docs/rules-for-assistants.md` holds the rules for coding assistants. The Drizzle and Kysely code of the `coming-from-*` pages is type-checked against the installed devDependencies. `docs/.vitepress/playground/` is the playground page: `plugin.ts` bundles `dist/` and its declarations into the site, `service.ts` is TypeScript in a worker, `sandbox.ts` runs the visitor's code in a sandboxed frame, and `state.ts` reads and writes the URL fragment. Code from a URL never runs before the visitor presses Run. `docs/test/` tests the built page in a browser, in CI only.

## Public API

The public API is the new core in `src/query`. Internals (AST factories, printer classes, DDL builder classes, normalize and optimize internals, plugin classes) are not exported. The breaking changes of each version, 0.2 to 0.9, are in [MIGRATION.md](./MIGRATION.md).

- `sumak({ dialect, schema, driver?, plugins?, hooks?, onQuery?, onQueryError?, log?, sqlComments?, defaults?, errors?, inList?, normalize?, optimize?, maxParameters? })` (`optimize: { rules }`, `defaults: { timeoutMs }`, no limit by default, `errors: { params, wrapDriverErrors, callSite }`) returns `Sumak<S, D>`. `tables` is gone: the schema is `defineSchema({ tables, relations?, casing?, enums?, schemas?, sequences?, roles?, grants? })` with the chained `.views()`, `.functions()`, `.triggers()`, `.rls()` and `.policies()`.
- The dialect is in the type. `Dialect<D>` and `Supports<D, F>` gate statements (RETURNING, ON CONFLICT, MERGE, UPDATE ... FROM, ...) at compile time; functions a database lacks are not exported from its entry. A dialect carries the server version it targets (the oldest supported release when none is given); a feature newer than it throws `UnsupportedDialectFeatureError` at compile, and a literal version also narrows the types. Anything else that is unsupported throws the same error at compile. A statement over the database's parameter or row limit throws `ParameterLimitError`, a name over its limit `IdentifierTooLongError`.
- Every callback gets the scope, a map of alias to row: `.where(({ users }) => users.id.eq(1))`. The null-extended side of an outer join is nullable; the output row holds only what was selected.
- One `Expression<T>` class carries the operators as methods. `and`, `or`, `not`, `exists`, `notExists`, `scalar`, `val`, `column`, `expr`, `sql` and `placeholder` are exported from `sumak`.
- Columns are nullable unless `.notNull()` or `.primaryKey()`. `serial()` is not a primary key. `.defaultTo` makes a column optional on insert; `generatedAlwaysAs` removes it from insert and update.
- A column has a TypeScript key and a database name: `defineSchema({ casing: "snake_case" })` or `.name("…")`; the `camelCase` plugin is gone. The AST, plugins, hooks and rows use keys; `mapNames` (`src/query/map-names.ts`) writes database names right before the printer, and DDL, diff and migrations work on a lowered schema of database names. Raw SQL text is never mapped.
- UPDATE and DELETE (and `softDelete()` / `restore()`) need `.where()` or `.allRows()`. The check runs after the plugins: a WHERE that filters nothing counts as none, and predicates a plugin added do not count.
- A parameter is null, a boolean, a finite number, a bigint, a string, a valid `Date` or a `Uint8Array`. JSON is `sql.json()` or a json column, PostgreSQL arrays are `sql.array()`; anything else throws. `limit()`, `offset()` and frame offsets take non-negative safe integers; a limit and an offset are bound parameters (or a `placeholder()`), except in the text of a view or a function body. `inList: "array"` binds an IN list as one PostgreSQL array.
- Reading: `relations: ({ one, many }) => ...` in `defineSchema()` and `.with({ posts: true })` read related rows in one statement; `jsonArrayFrom()` and `jsonObjectFrom()` do it for any query. `relations(schema).users.posts.exists(users, where?)`, `.notExists()` and `.count()` filter, count and order by related rows (`src/query/relation-filters.ts`, a standalone function so that a bundle without it does not carry it). `db.select(() => ...)` has no FROM. `distinctOn()` and `limit(n, { withTies: true })` work on every dialect. `selectAllExcept()`, `db.count()` / `.count()`, `.paginate()`, `.cursor().page()`, `.validateWith()` (any Standard Schema), and `$notNull` / `$narrowType` / `$castTo` (types only).
- Filtering: `contains` / `startsWith` / `endsWith` escape the text, `whereEq({ ... })` is on select, update and delete, `tuple(a, b).in([[1, 2]])` compares rows. Expressions have `.collate()` and `.ignoreNulls()`.
- Sources: table functions named with `.as()` (`generateSeries`, `unnest`, `jsonElements`, `jsonEntries`, `stringSplit`), CTE options (`materialized`, `columns`, `search`, `cycle`), `hints` and `.option()`, `db.tableSample()`.
- Writes: `onConflict()` (also without columns), `update().from()`, `deleteFrom().using()` and `orderBy()` with `limit()` work on every dialect; `values(rows, { strategy: "unnest" })` is PostgreSQL only.
- The `sql` template embeds any expression; `sql.join`, `sql.id`, `sql.list`, `sql.json`, `sql.array(values, type)`. `undefined` throws. On PostgreSQL a bound number, boolean or `Date` in a select list gets a cast.
- A computed value is decoded by what it returns (`src/query/function-results.ts` has one entry per function): `sum()` is a `bigint` for a `bigint()` column and a string for a `numeric()` one, `avg()` a string for a `numeric()` one, every other sum and average a number; comparisons are booleans. A number that cannot be exact throws `ResultDecodeError`. `sqlFn()`, `sql` and `.cast()` stay as the client returns them. A value compared with a computed column is encoded by the codec behind it (`param-codecs.ts`).
- An error holds no parameter value unless `errors: { params: true }` (`DbError.params`, `ValidationError.value`).
- `.toSQL()` is the one way to SQL; `{ pretty: true }` breaks it into lines, and `.toDebugSQL()` writes the values in, for reading only. `.many()`, `.one()`, `.first()`, `.exec()`, `.stream()` run it. `.toCompiled<P>()` and `db.prepared()` are the fast path.
- Many statements or rows: `db.batch([...])` runs selects and writes as one (all or nothing), `db.insertMany(table, rows, { chunkSize })` splits an INSERT at the parameter limit, `db.copyInto(table, rows)` uses COPY on PostgreSQL with the `copyFrom` option of `pgDriver` and chunked INSERTs elsewhere.
- `withReplicas(db, [driver])` (`src/replicas.ts`) adds `db.replica`, the next read replica, whose type has no writes; events carry `target`. `db.listen(channel)` (`src/driver/listen.ts`) reads a PostgreSQL channel on a connection of its own, with a driver that has `capabilities.listen`. `capabilities.castParams` is for a client that types every parameter (`dataApiDriver`).
- `sumak/pg` has PostGIS (`src/query/spatial.ts`), range (`ranges.ts`) and `pg_trgm` (`trigram.ts`) functions; `geometry(shape, srid)` reads GeoJSON and `tstzrange({ mode: "object" })` an object.
- The text of a statement compiled twice is kept by its structure (`src/query/statement-cache.ts`, `statement-key.ts`): a field added to an AST node must be read or refused in the key. Compile hooks, `optimize` rules, `inList: "array"` and a rewriting plugin that is not declared structural turn it off; `multiTenant`, `softDelete`, `withSchema`, `queryLimit` and `audit` without `userId` declare it with `markStructural()`.
- `db.withContext(value)` returns an instance that carries a value: `tenantId`, `ability`, `userId` and the `defaults` functions get it, hooks have `ctx.context`, events `event.context`. `db.close()` (and `await using`) closes the driver's pool or connection; later calls reject with `ConnectionClosedError`.
- Reading a column a table does not have throws `UnknownColumnError` when the query is built, with the closest name (`src/query/known-columns.ts`, `src/utils/suggest.ts`). A source whose columns are not known (raw SQL) is not checked.
- `contains()`, `startsWith()` and `endsWith()` match user text literally; `like()` leaves the wildcards active. `whereEq({ column: value })` is an AND of equalities, `null` is `IS NULL` (`src/query/where-eq.ts`).
- `db.count(table, where?)` and `count()` on a select return a number, `toCountSQL()` the statement (`src/query/count-query.ts`). The plugins run inside the counted query.
- `onConflict([...], { where })` names a partial unique index; the predicate takes no parameters (`src/ast/parameterless.ts`). `values(rows, { strategy: "unnest" })` sends one array per column on PostgreSQL (`src/query/unnest.ts`).
- `.cursor(...).page({ after, before, secret })` and `.paginate({ page, pageSize })` read pages (`src/query/page.ts`). A cursor key is read as the text the database writes (`CastNode.exact`, printed per dialect). `.validateWith(schema)` takes any Standard Schema and runs after decoding and result plugins; `sumak/validate` makes `insertSchema` / `updateSchema` / `selectSchema` from the schema. `$narrowType`, `$notNull` and `$castTo` change types only.
- Plugins are factory functions: `softDelete`, `audit`, `multiTenant`, `queryLimit`, `optimisticLock`, `dataMasking`, `subjectType`, `caslAuthz`, `withSchema`, `defaults`, `validators`, `normalizeStrings`, `debugLogger`. `queryLimit` limits the statement itself, never a subquery; `validators({ users: true })` checks values against their columns. A plugin option names a table by its schema key (`"billing.invoices"` for a namespaced table); one that names a table the schema does not have, or a default column (`deleted_at`, `tenant_id`, ...) a listed table lacks, throws at `sumak()` and `db.use()` (`validate-targets.ts`).
- Other exports: `tx` (TCL nodes), `createRule`, `TransactionClosedError`, `ConnectionClosedError`, `caslToSumakWhere`, the error classes, `findRawNodes` / `hasRawNodes` / `setUnsafeWarnHandler`, the Driver types, `AbortError`, `withSignal`, `DbError`, `QueryTimeoutError`, `UnsupportedDriverFeatureError`, `TransactionCloseError`, the types `DbErrorKind`, `DriverCapabilities`, `RunOptions`, `StreamOptions`, `RetryOptions`, `TransactionSettings`, `Transaction`, `ControlledTransaction`, `InsertManyOptions` and `CopyResult`, `MissingDriverError`, `UnexpectedRowCountError`, `FEATURES` / `supportsFeature` / `assertFeature` / `dialectsForFeature`, `customType`, `sequence`, `role`, `grant`, `escapeLike`, `ParameterLimitError`, `IdentifierTooLongError`, `InvalidCursorError`, `ResultValidationError`, `InferRow`, `Problem` (a type error with a message), the types `Dialect`, `DialectVersion`, `Engine` and `Capabilities`, and the `Infer*Model` types.

### Sub-paths

`sumak`, `sumak/pg`, `sumak/mysql`, `sumak/sqlite`, `sumak/mssql` (dialect, its functions and the column types only that database has: `vector`, `inet`, `tinyint`, `blob`, `nvarchar`, ...), `sumak/ddl`, `sumak/migrate`, `sumak/introspect`, `sumak/validate` (`insertSchema`, `updateSchema`, `selectSchema` as Standard Schemas), `sumak/otel`, `sumak/testing` (`driverContract()`, `testDb()`, `testTransaction()`, experimental), `sumak/sql` (what a `.sql` file typed by `tsc` is made of), `sumak/sql/register` (loads SQL files at run time in Node, Bun and Deno), `sumak/sql/plugin` (`viteSqlFiles`, `rolldownSqlFiles`, `esbuildSqlFiles`, `bunSqlFiles`), `sumak/cli`, `sumak/drivers/pg`, `sumak/drivers/mysql2`, `sumak/drivers/better-sqlite3`, `sumak/drivers/node-sqlite`, `sumak/drivers/bun-sql`, `sumak/drivers/bun-sqlite`, `sumak/drivers/d1`, `sumak/drivers/libsql`, `sumak/drivers/mssql`, `sumak/drivers/aws-data-api`, `sumak/drivers/neon-http`, `sumak/drivers/pglite`, `sumak/drivers/postgres-js`.

`sumak/migrate` exports `diffSchemas`, `planMigration`, `applyMigration`, `runPlan`, `readLiveSchema`, `createMigrator`, `serializeSchema`, `splitMigrationSql`, `lintPlan` and the migration errors; `sumak/cli` exports `defineConfig`, `readMigrationFiles`, `runCli` and `CliError`.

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

- `retry: { attempts, backoffMs }` runs the callback again after a deadlock or a serialization failure; `settings: { "app.tenant_id": 7 }` sets session values for one transaction; `trx.afterCommit(fn)` and `trx.afterRollback(fn)` run after the outcome. `db.startTransaction()` returns a `ControlledTransaction` with `commit()`, `rollback()` and savepoints.
- Driver options: `pgDriver(pool, { cursor, copyFrom, namedStatements, cancel, cancelClient, init })`, `mysql2Driver(pool, { cancelConnection, init })`, `betterSqlite3Driver(db, { foreignKeys, statementCache, init })`, and `init` on `mssqlDriver`. `.stream()` on pg needs `cursor`.
- `Driver.capabilities` is required and checked at `sumak()`: the dialect, transactions, savepoints, isolation levels, stream, cancel. What it does not have throws `UnsupportedDriverFeatureError` before anything is sent; `.stream()` never buffers.
- `RunOptions` (`signal`, `timeoutMs`, `label`) is what every method that runs a statement takes. `defaults.timeoutMs` limits each statement, never a transaction or a migration. sumak runs the clock and gives the driver a signal; past it the call rejects with `QueryTimeoutError`.
- A driver's error becomes a `DbError` (`kind`, `sql`, names, `cause`) in one place, `src/driver/wrap-error.ts`; its message never holds a value. `SumakError`s and what a transaction callback throws pass unchanged.
- After a `deadlock`, a `serialization` failure or MySQL's 1205 the transaction is over: no further statement, ROLLBACK, and `db.transaction()` rejects with that error even if the callback caught it.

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
- A function `tenantId` is read on every call, also of a compiled query, and gets the value of `db.withContext()`. A function `ability` makes a compiled query compile again at every call (`Binding.perCall` in `late-bound.ts`).
- `caslAuthz` follows CASL rule priority (a `cannot` subtracts from the `can` rules defined before it); an ability with no `can` rule for the action is forbidden.
- `multiTenant({ strict: true })` throws `CrossTenantJoinError` when a listed and an unlisted table meet in one SELECT, on either side; `.crossTenant({ reason })` opts out.
- A `defineSchema` view whose query reads a scoped table throws `RowScopeError` when selected or joined, unless the view is listed in `tables` (it needs the tenant column) or named in the plugin option `unscopedViews`.
- `softDelete` filters the same positions (every join, `UPDATE … FROM`, `DELETE … USING`, MERGE); a `deleteFrom()` of the table itself stays a hard delete.
- An FTS5 table with `content` over a scoped table is filtered by `rowid IN (SELECT <key> FROM <content> WHERE …)` (`forSearchTables` in `plugin/types.ts`); one that holds its own text is listed like any table.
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
  /* reshape rows */
})
```

Order in `compile()`: `<verb>:before`, `query:before`, rewrite rules, plugins, normalize, all-rows check, printer, `query:after`. A before-hook never sees plugin predicates and cannot remove them.

### Query events

Every statement run through an instance gives `onQuery` a start and an end or error event. `operation`, `table`, `tables`, `label`, `crossTenantReason` and `sensitiveParams` come from the final AST (`src/driver/statement.ts`, a non-enumerable property of the compiled query), never from the SQL text; `txId`, `depth` and `attempt` come from the scope. `{ ...query }` loses them.

- `.label(name)` and the run option `label` (it wins) name a statement; `sqlComments: true` sends `/* label=... */` before it. A label outside `[A-Za-z0-9 _.:/-]{1,128}` throws. `toSQL()` never changes. A statement name is a hash of the text sent.
- `onQuery` gets raw values. `log`, `debugLogger` and `sumak/otel` print types only, unless `params` says otherwise, and never the message of a driver error (`src/driver/redact.ts`).
- `.sensitive()` on a column hides its parameters everywhere. With one such column in the schema, a parameter not tied to a column that is not sensitive is hidden too (the marking pass is in `src/query/param-codecs.ts`).
- What a listener throws or rejects with goes to `onQueryError`, else once per listener to `console.error` (`src/driver/listeners.ts`).

### Schema as code

`withComputed(schema, { users: ({ users }) => ({ ... }) })` declares computed fields: an expression that a select, a where and an order by name like a column, expanded when the query is built. `defineTable(name, columns, { partitionBy, partitions })` declares a partitioned PostgreSQL table (`src/schema/partitions.ts`); without `partitions` no migration touches them.

`defineSchema(...).views().functions().triggers().rls().policies()` describe the database as typed code: a view's rows and a function's arguments are typed, a function is called as `db.fn.<key>(args)`. `schemas: ["billing"]` lists the PostgreSQL / SQL Server namespaces of `"billing.invoices"` table keys, `sequences` holds PostgreSQL sequences, `roles` and `grants` PostgreSQL roles and table privileges, and `defineTable(name, columns, { catalog })` is a table in another database that the migration never touches. `diffSchemas` / `planMigration` / `applyMigration` take a `Schema` or a plain tables record. Removing a view, function, trigger, policy, RLS entry or grant is not gated by `allowDestructive`; `DROP TABLE` / `DROP COLUMN` / `DROP TYPE` and dropping a namespace, sequence or role are. Enums, functions, RLS, policies, sequences, roles and grants are PostgreSQL only; a trigger runs a function on PostgreSQL and the statements of `.body({ mysql, mariadb, sqlite, mssql })` elsewhere (`src/printer/ddl-triggers.ts`), and live triggers are compared by their text (`src/introspect/triggers.ts`); an `fts5()` table of `sumak/sqlite` is created, compared and made anew by `src/migrate/diff-fts5.ts`, and one with `content` gets the triggers of `src/schema/fts5-sync.ts`, also when the schema declares no triggers; MySQL and SQLite throw for the DDL of a namespace or a sequence. A plan is ordered (a table is dropped after the foreign keys that depend on it) and every step is one statement; named constraints are compared by body, `renames` entries that match nothing throw `MigrationRenameError`, and a NOT NULL column added without a default needs `backfill`. A failed step throws `MigrationStepError`. `plan.modes[i]` says how a step commits: `shared` (one transaction with its neighbours), `own` (`ALTER TYPE … ADD VALUE`, first in the plan, and `VALIDATE CONSTRAINT`, near the end) or `none` (`CONCURRENTLY`, and every step on MySQL and MariaDB); `MigrationStepError.applied` lists what stays committed. A change SQLite cannot ALTER rebuilds the table once (`src/migrate/rebuild-sqlite.ts`, `__sumak_new_<table>`); `run-rebuild.ts` runs it with foreign keys off and rolls back on a broken reference, view, or lost index, trigger, COLLATE, DEFERRABLE or ON CONFLICT; in a migration file the header `-- sumak:rebuild` asks for the same rules (`file-rebuild.ts`), and a foreign key of the live table is lost only when a `-- sumak:drops foreign key …` header names it. NOT NULL and CHECK use ALTER with `sqliteDialect({ version: "3.53" })`. A type change of a column under a key takes the keys off and puts them back on MySQL, MariaDB and SQL Server (`lift-keys.ts`). `enumRebuild: true` (CLI config `migrate.enumRebuild`) rebuilds a PostgreSQL enum that loses or reorders values. `lock` is `"advisory"`, `false` or `{ acquire, release }`; the wait ends after `lockTimeoutMs` (30000) with `MigrationLockTimeoutError`, and `ddlLockTimeoutMs` limits the wait for a table lock (all lock SQL is in `src/migrate/lock.ts`). `safe: true` (`migrate.safe`) adds PostgreSQL foreign keys and checks `NOT VALID`, validates them in `own` steps and proves SET NOT NULL with a temporary check; `IndexDef.concurrently` or `concurrentIndexes: true` (`migrate.concurrentIndexes`) builds and drops indexes with `CONCURRENTLY` (`src/migrate/online.ts`; tables the plan creates and partitioned tables stay plain, an INVALID index is rebuilt). `lintPlan(plan, { dialect })` (`lint.ts`) lists the steps that block or lose data; `migrate plan`, `push` and `generate` print them on stderr; `plan` marks `[blocking]` and has `--json`, `plan` and `generate` have `--fail-on warning`. Before the first statement `runPlan` counts NULLs under a new NOT NULL and duplicates under a new unique key (`data-checks.ts`) and throws `MigrationWouldFailError`; `migrate plan` counts them too, and `migrate verify` for each file whose text `generate` still makes from its snapshots (`dataCheck` in `cli/commands/verify.ts`). `generate` writes a file for each group of steps that commits alone (`stepGroups`). MySQL is never wrapped in BEGIN; on SQLite `--no-transaction` needs `--no-lock`. `sumak migrate generate` compares the newest snapshot with the schema and opens no database; `migrate up` applies the files; `migrate push` and `plan` read the live database through `readLiveSchema()`. The CLI manages only the kinds the schema declares, needs `--allow-destructive` to drop live objects the schema lacks, takes a `defineSchema()` value or a `sumak()` instance as `schema()`, and builds its dialect with the defaults (the oldest version, no MariaDB flavor). The config keys `migrate` (`driver`, `shadow`, `lock`, `lockTimeoutMs`, `ddlLockTimeoutMs`, `enumRebuild`, `safe`, `concurrentIndexes`, `exclude`, `schemas`, `recreateViews`) and `introspect` (`include`, `exclude`, `schemas`, `types`) are read; `introspect` needs `--force` to overwrite a file. `migrate check` compares files, newest snapshot and schema offline (exit 2 on a difference), `--against live` the database with that snapshot; `migrate verify` runs the pending files in one transaction and rolls it back, `--shadow` applies all of them to `migrate.shadow`; `migrate baseline` records a first file without running it; `migrate squash` writes a `-- sumak:replaces <ids>` file, whose history rows `up` puts in place of the old ones (`stateOf` in `migrator.ts`). `check`, `verify` and `baseline` ignore `recreateViews`. `sumak generate` and `sumak migrate` without a subcommand are errors. Exit codes: 0 done, 1 an error, 2 a difference (`check`, `verify --shadow`).

### DDL printing

`generateDDL` prints namespaces, sequences, roles and enums, then tables with their indexes, then grants. SQL Server names unique, check and foreign-key constraints `<table>_<column>_key`, `_check` and `_fkey`. MySQL prints `serial` as `int AUTO_INCREMENT` and `bigserial` as `bigint AUTO_INCREMENT`, and a column-level `.references()` creates a named foreign key. An auto-increment column that is not a key throws on SQLite and MySQL. MySQL prints `timestamp()` and `timestamptz()` as `datetime(6)`. `text().oneOf([...])` is a named CHECK on PostgreSQL, SQLite and SQL Server and an `ENUM` on MySQL.

## Build & Scripts

```bash
bun install            # package manager: bun 1.5 (bun.lock); TypeScript 7.1
bun run build          # tsdown (rolldown), unbundled ESM + .d.mts per src file, with maps to the shipped src/
bun run dev            # vitest watch
bun run lint           # oxlint + oxfmt --check
bun run lint:fix       # oxlint --fix + oxfmt
bun run fmt            # oxfmt
bun run test           # lint && typecheck && vitest run
bun run typecheck      # tsc -b, without output: src, tests, clients and Bun
bun run api            # rewrite api/*.api.md from dist/*.d.mts (after bun run build); api:check fails on a diff
bun run test:jsdoc     # type-check every ts fence in src JSDoc against dist/ (after bun run build)
bun run test:docs      # type-check the snippets of README, MIGRATION and docs/ and compare their SQL (after bun run build)
bun run docs:reference # rewrite the generated pages and tables of docs/ (after bun run api); docs:check fails on a diff
bun run types:budget   # instantiations on 10 / 50 / 100 tables, fails above +15 % (after bun run build); --update rewrites it
bun run size           # gzipped size per dialect, fails above +5 % (after bun run build); --update rewrites it
bun run smoke <cell> <tgz>   # install a packed tarball in an empty project and use it
bun run agents:tree    # rewrite the file tree in this file from git ls-files src; agents:check fails when it is stale
bun run changelog      # write the CHANGELOG.md section of the version in package.json from the commits since the last tag; --check only checks them
bun run release        # changelog --check && test && build && bumpp, which runs changelog before the release commit (tag push triggers npm publish in CI)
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
- **Frozen AST nodes** — `.build()` and every node a hook, a rule or a plugin that is not declared structural receives is deeply frozen; a statement that is only printed is not
- **Dialect-agnostic core** — printers handle dialect differences, not builders
- **Parameters by default** — never inline user values into SQL strings
- **Type nesting ≤ 5 levels** — keep IDE responsive (tsgo and tsc both have 100-depth limit)

## Testing

- **Framework:** vitest, in four projects (see `vitest.config.ts`): `unit` (shared module graph), `isolated` (files that touch globals, `process`, `vi` or node I/O, plus `bench/`), `pglite` (files that boot PGlite, max 4 workers) and `pglite-isolated` (PGlite files that also touch globals; runs last)
- **Where checks run:** in the PR's CI workflow, not on the dev server. Agents run only `bun run lint`
- **CI:** `ci.yml` is also the release gate: `release.yml` calls it on the tagged commit and publishes the tarball its `pack` job made. `pack` runs publint, attw and `test/package/` on that tarball; `workerd` also runs the driver contract inside a worker with a D1 binding; the `quickstart` cell of `smoke` runs the README quick start as a reader does; `smoke` and `workerd` install it on Node 24.0.0 / 24 / 26, Bun, Deno, workerd and TypeScript 5.9 / 7; `codemod` also runs `sumak-codemod` on Node 22.12.0, its own minimum, because it starts in projects of 0.3; `examples` type-checks and runs every directory of `examples/` from it next to PostgreSQL; `docs` builds the site and runs lychee over every Markdown page and the built site; `pages.yml` deploys the site from main once GitHub Pages has GitHub Actions as its source; `zizmor` audits the workflows. Actions are pinned by commit SHA
- **Benchmarks:** `bench.yml` measures a pull request with the label `bench` against its base, kysely and drizzle, profiles the head, and writes the report to the job summary and the artifact `bench-results`; it is no required check. No benchmark numbers are kept in the documentation
- **Pull requests:** `pull-request.yml` checks the title and description, which the squash commit takes: a `!` needs a description and a trailer `Migration: #<anchor>` naming a heading of MIGRATION.md (`scripts/changelog.ts`). A change under `bench/__snapshots__/` needs the label `sql-output`. `release.yml` runs the changelog check again before it publishes and makes the GitHub release notes from `CHANGELOG.md`. `STABILITY.md` is the promise for 1.0
- **CI servers:** `live-servers` runs MySQL 8.4 / 9.7, SQL Server 2019 / 2022 / 2025 and PostgreSQL 16 with pgvector; `live-postgres` runs PostgreSQL 15 to 19; `live-postgis` runs PostGIS 3.5 on PostgreSQL 17; `live-mariadb` runs MariaDB 10.11, 11.4, 11.8 and 12.3; `live-sqlite` runs SQLite 3.45.0 (built into better-sqlite3) and the bundled one. Each cell names its version in `LIVE_<ENGINE>_VERSION`; a suite takes its dialect from `test/helpers/live-server.ts`, so it is built for the server it runs on
- **Drivers:** every `./drivers/*` export has `test/drivers/conformance/<name>.test.ts`, which runs `driverContract()` of `sumak/testing`; `test/package/exports.test.ts` fails without it, or when CI does not run it. A driver of the Bun runtime has its tests in `test/**/bun-*.test.ts`: they import `bun:test`, vitest skips them, `test/types/bun` type-checks them and the last steps of the `drivers` job run them (`bun-sql` on Bun 1.5.0 in the oldest cell). The `drivers` job has two cells: the oldest client of each range in `peerDependencies` on Node 24.0.0 and Bun 1.3.0, and the newest on Node 24 and the latest Bun; a new driver adds its files to those steps, not a job. A new driver is an adapter in `src/drivers/`, its conformance test, the export and the optional peer in `package.json`, and a row in `scripts/driver-table.ts`
- **Project agents:** `.claude/agents/` holds `core-engineer` (src, test, bench) and `docs-engineer` (README, docs/, AGENTS.md, examples)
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
