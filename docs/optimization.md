# Query Optimization

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

Every statement is normalized before it prints. Rewrite rules are yours to add: there are none by default, because a rule that changes which rows a statement selects does not belong in a default pipeline.

## Normalization (NbE)

Enabled by default. Only exact passes, so a normalized statement selects the same rows on every dialect and keeps every parameter:

- **Flatten AND/OR:** `(a AND (b AND c))` → `(a AND b AND c)`
- **Drop TRUE conjuncts:** `x AND true` → `x`, and `WHERE true` is no WHERE
- **Fold integer arithmetic:** `1 + 2` → `3`, for `+`, `-` and `*` when the operands and the result fit in 32 bits

Predicates and parameters are never removed or merged, even when two of them hold the same value: collapsing them would make the emitted SQL a function of what the caller passed, and one call site emitting several SQL texts costs the database its prepared-statement plan.

`normalize` is `true`, `false`, or an object with `flattenLogical`, `simplifyTautologies` and `foldConstants`.

```ts
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const withoutNbe = sumak({ dialect: pgDialect(), schema, normalize: false })
```

## Rewrite rules

```ts
import { createRule, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const defaultLimit = createRule({
  name: "default-limit",
  match: (node) => node.type === "select" && !node.limit,
  apply: (node) =>
    node.type === "select" ? { ...node, limit: { type: "literal", value: 1000 } } : node,
})

const limited = sumak({ dialect: pgDialect(), schema, optimize: { rules: [defaultLimit] } })

limited.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" LIMIT $1
// params: [1000]
```

`optimize: { rules, maxIterations? }` runs the rules in order, over and over, until none changes the statement (at most 10 passes by default). They run after the before-hooks and **before the plugins**, so a rule never sees the predicates a plugin adds and cannot remove them.
