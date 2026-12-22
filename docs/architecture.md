# Architecture

sumak uses a 7-layer pipeline. Your code never touches SQL strings — everything flows through an AST.

```
┌─────────────────────────────────────────────────────────────────┐
│  1. SCHEMA                                                      │
│     sumak({ dialect, schema: defineSchema({ tables }) })        │
│     → DB type auto-inferred, zero codegen                       │
├─────────────────────────────────────────────────────────────────┤
│  2. BUILDER                                                     │
│     db.selectFrom("users").select("id").where(...)              │
│     → Immutable, chainable, fully type-checked                  │
├─────────────────────────────────────────────────────────────────┤
│  3. AST                                                         │
│     .build() → SelectNode (frozen, discriminated union)         │
│     → ~40 node types, Object.freeze on all outputs              │
├─────────────────────────────────────────────────────────────────┤
│  4. BEFORE-HOOKS AND REWRITE RULES                              │
│     "select:before" … "query:before", then optimize: { rules }  │
│     → Yours; no rule is built in                                │
├─────────────────────────────────────────────────────────────────┤
│  5. PLUGINS                                                     │
│     Plugin.transformNode(), in the order listed                 │
│     → Multi-tenancy, soft delete, authorization, audit          │
├─────────────────────────────────────────────────────────────────┤
│  6. NORMALIZE (NbE) AND CHECK                                   │
│     Flatten AND/OR, drop TRUE conjuncts, fold int32 arithmetic  │
│     → Then UPDATE and DELETE must have a WHERE or .allRows()   │
├─────────────────────────────────────────────────────────────────┤
│  7. PRINTER                                                     │
│     .toSQL() → { sql: "SELECT ...", params: [...] }             │
│     → Dialect-specific: PG ($1), MySQL (?), SQL Server (@p0)    │
│     → Then "query:after"                                        │
└─────────────────────────────────────────────────────────────────┘
```

## Why AST-first?

The query is never a string until the very last step. This means:

- **Plugins can rewrite queries** — add WHERE clauses, prefix schemas, transform joins
- **Hooks can inspect and modify** — logging, tracing (root statement only), before the plugins
- **Normalize simplifies** — flattening, TRUE conjuncts, integer constants; never a predicate or a parameter
- **Rewrite rules are opt-in** — `optimize: { rules }`, run before the plugins
- **Printers are swappable** — same AST, different SQL per dialect
- **No SQL injection** — values are always parameterized

## Key design decisions

- **Params at print time** — no global state, no index tracking during build
- **Immutable builders** — every method returns a new instance
- **Scope callbacks** — `({ users }) => users.age.gt(18)` with full type safety
- **Phantom types** — `Expression<T>` carries type info with zero runtime cost
- **Dialect in the type** — a statement or function a database lacks does not compile there
- **NbE normalization** — exact simplification before printing
- **Compiled queries** — pre-bake SQL at setup, zero AST walk at runtime
