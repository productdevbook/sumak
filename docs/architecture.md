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
│     → .build() freezes the whole tree                           │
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

## Kept statement texts

An instance keeps the SQL text of a statement it compiles again. The first two times a statement goes through the whole pipeline; from the third on, sumak only looks up the text and encodes the parameters.

- The key is the structure of the AST: tables, columns, operators, the length of each list, the kind of each value, and the number of a `LIMIT` or an `OFFSET`. A bound value is not in it, and none is kept.
- The number of texts and their length have a limit, so a program that makes new statements all the time does not grow.
- It covers `SELECT`, `INSERT`, `UPDATE`, `DELETE` and `MERGE`, with WITH queries, set operations, upserts, `INSERT … SELECT`, windows and row locks.
- It works on an instance with `multiTenant`, `softDelete`, `withSchema`, `queryLimit`, or `audit` without `userId`. The tenant id is not part of the text: it is read at every call, and one that is missing is refused as always. An instance made with `db.use()` keeps texts of its own.

These compile in full at every call:

- Every statement of an instance with a compile hook, `optimize` rules, `inList: "array"`, or another plugin that rewrites statements: `caslAuthz`, `optimisticLock`, `audit` with `userId`, or one of your own.
- A statement with a part that the key does not cover: a `sql` template that binds a value, `sql.json()` or `sql.array()`, `distinctOn()`, `values()` or a table function as a source, a graph table, an `unnest` insert, full-text search, `ANY` or `ALL`, a [PostGIS](./postgis.md), [range](./ranges.md) or trigram function, a [relation filter](./relations.md#filter-count-and-order-by-a-relation), and a set operation with a WITH query in it.
- A statement that writes the tenant column itself.

The walk over the AST for the key stays. [`.toCompiled()`](./compiled-queries.md) saves that too.

## Frozen nodes

`.build()` returns a tree that is frozen to its leaves, and so is every node that a hook, a rule or a plugin of your own receives: change one by returning a new node. A bound value, such as a `Date` or an object, is yours and is not frozen. The nodes of a statement that is only printed are not frozen, because no one else sees them.
