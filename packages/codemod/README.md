# sumak-codemod

Rewrites a project from sumak 0.3 to 1.0.

```sh
npx sumak-codemod 1.0 --dry-run   # what it would do; writes nothing
npx sumak-codemod 1.0             # the whole project; or name paths after 1.0
```

Commit your work first: with uncommitted changes in the git tree it rewrites nothing, unless you pass
`--allow-dirty`. Give it the whole project at once: a schema and the queries that use it are changed
together. It reads `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` files and
`package.json`, and skips `node_modules`, build output, what git ignores and directories that start
with a dot.

It rewrites:

- `sumak/schema` to `sumak`, and `DDLNode` to `sumak/ddl`
- `Selectable`, `Insertable` and `Updateable` to `InferSelectModel`, `InferInsertModel` and
  `InferUpdateModel`, and `SumakConfig` of `sumak/cli` to `CliConfig`
- `rules` and `optimizeQueries` to `optimize: { rules }`
- `dbName` of `createOtelListener()` to `namespace`
- `defineConfig({ dialect, driver, schema, outFile })` to `defineConfig({ db, introspect })`
- `camelCase()` to `casing: "snake_case"`, with the columns of the schema and of the queries
- `sumak migrate` and `sumak migrate up` in the scripts of `package.json` to `sumak migrate push`

Every other change it finds it leaves as it is and prints with the file, the line and the heading of
[MIGRATION.md](https://github.com/productdevbook/sumak/blob/main/MIGRATION.md) that explains it. That
includes one of the changes above where it cannot be certain. A second run changes nothing.

Then install sumak 1.0 and run your formatter, `tsc` and your tests.
