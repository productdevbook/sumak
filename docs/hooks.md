# Hooks

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

<!-- docs:use getting-started#instances -->

```ts norun
// Query logging
db.hook("query:after", (ctx) => {
  console.log(`[SQL] ${ctx.query.sql}`)
})

// Modify the AST before compilation
db.hook("select:before", (ctx) => {
  // Inspect or adjust the root query: tags, logging, tracing.
})

// Transform results
db.hook("result:transform", (rows) => {
  return rows.map((row) => ({ ...row, seenAt: Date.now() }))
})

// Unregister
const off = db.hook("query:before", (ctx) => undefined)
off()
```

Hooks can also be given at construction: `sumak({ hooks: { "query:after": handler } })`.

Order inside `db.compile()`: the typed before-hook (`select:before`, `insert:before`, `update:before` or `delete:before`), then `query:before`; then your rewrite rules, the plugins, normalization and the check that UPDATE and DELETE have a WHERE; then the printer, then `query:after`. A before-hook gets the statement as it was built. It does not see the predicates plugins add, and the plugins run on whatever it returns, so a hook cannot take a plugin's predicate off. `query:after` gets the final node and SQL. `result:transform` runs on the rows after the query.

Hooks fire once, for the root statement. Subqueries, CTEs and the embedded SELECT of a `CREATE VIEW` are not passed to them, so do not use a hook for tenant isolation: use [`multiTenant`](./multi-tenant.md#multitenant), a plugin, which rewrites every level.
