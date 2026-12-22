# CASL

<!-- docs:use plugins#plugins -->

The examples use the schema of [Plugins](./plugins.md).

## subjectType (CASL / authorization)

Stamp every row coming back from a mapped table with a stable subject-type string. Authorization libraries like CASL can then match rules against the row directly, without the caller having to wrap results in `as(row, "Message")`.

<!-- docs:setup
import { createMongoAbility } from "@casl/ability"

const ability = createMongoAbility([{ action: "update", subject: "Post" }])
-->

```ts norun
import { sumak, subjectType } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  driver,
  schema,
  plugins: [subjectType({ tables: { posts: "Post", users: "User" } })],
})

const post = await db
  .selectFrom("posts")
  .select("id", "title")
  .where(({ posts }) => posts.id.eq(1))
  .one()
// post.__typename === "Post"

// CASL — a rule referencing "Post" matches without a manual cast.
ability.can("update", post)
```

Customise the field name with `field: "_subject"`. The plugin never overwrites a field already present on the row. It fires on `.many()` / `.one()` / `.first()` — driverless `toSQL()` flows return unchanged SQL.

## caslAuthz (CASL rules → AST WHERE injection)

Turn a CASL `Ability` into SQL. The plugin rewrites every `SELECT` / `UPDATE` / `DELETE` on a mapped table to `AND` in the CASL-derived predicate, wherever the table occurs (FROM, joins, `UPDATE … FROM`, `DELETE … USING`, upserts, MERGE), the same way `@casl/prisma`'s `accessibleBy` rewrites Prisma queries — but we inject straight into sumak's AST, so EXPLAIN, `onQuery`, rewrite rules, and normalized statement caches all see the filtered query.

<!-- docs:prelude casl -->

```ts
import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { caslAuthz, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const currentUserId = 7

const { can, cannot, build } = new AbilityBuilder(createMongoAbility)
can("read", "Post", { authorId: currentUserId })
can("read", "Post", { published: true })
cannot("read", "Post", { status: "archived" })
can("update", "Post", { authorId: currentUserId })
const ability = build()

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    caslAuthz({
      ability,
      subjects: { posts: "Post" }, // table → CASL subject string
    }),
  ],
})

db.selectFrom("posts").select("id", "title").toSQL()
// SELECT "id", "title" FROM "posts" WHERE ((("published" = $1) AND (NOT ("status" = $2))) OR (("authorId" = $3) AND (NOT ("status" = $4))))
// params: [true,"archived",7,"archived"]

db.update("posts")
  .set({ title: "x" })
  .where(({ posts }) => posts.id.eq(7))
  .toSQL()
// UPDATE "posts" SET "title" = $1 WHERE (("id" = $2) AND ("authorId" = $3))
// params: ["x",7,7]
```

No CASL import is needed on the sumak side — the plugin depends on the structural `ability.rulesFor(...)` contract (stable across `@casl/ability` 5.x and 6.x), so sumak stays CASL-peer-dep-free.

**Rule priority.** The plugin follows CASL: a rule defined later wins. A `cannot` removes rows only from the `can` rules defined before it, so each `can` becomes `condition AND NOT cannot…`, as in the query above, where `cannot("read", "Post", { status: "archived" })` was defined last. An unconditional `cannot` ends the walk: nothing defined before it matches. The `can` rules are OR'd.

**Forbidden (no `can` rule).** An action with no `can` rule is forbidden, also when the ability has only `cannot` rules: it selects nothing. By default the plugin throws `ForbiddenByCaslError` at compile time — fail-loud matches the `@casl/prisma` default. For Postgres-RLS-style silent zero rows use `onForbidden: "empty"`, which injects a false predicate (`FALSE`, and `(1=0)` on SQL Server) instead:

```ts
import { caslAuthz } from "sumak"

caslAuthz({
  ability,
  subjects: { posts: "Post" },
  onForbidden: "empty", // SELECT still runs, returns zero rows
})
```

**Custom action names.** Remap sumak verbs to your ability actions:

```ts
import { caslAuthz } from "sumak"

caslAuthz({
  ability,
  subjects: { posts: "Post" },
  actions: { select: "view", update: "edit", delete: "remove" },
})
```

**Scope.**

- Fires on `SELECT`, `UPDATE`, `DELETE` (plus `RETURNING` rows), upserts and MERGE.
- A table that is only read (a join, `FROM` / `USING`, a MERGE source) uses the read action. `DO UPDATE` and MERGE branches use the update or delete action. RIGHT, FULL and CROSS joins use a derived table, as in `multiTenant`.
- Raw SQL and graph-table sources are not covered.
- **INSERT is not touched**: CASL conditions can reference columns the caller didn't set (server defaults, triggers), producing false positives and false negatives. Check inserts application-side with `ability.can("create", subject(...))` or use `multiTenant` for tenant-column injection. The exception is `INSERT OR REPLACE` into a mapped table: it deletes the conflicting row without the delete rule being checked, so it throws `RowScopeError`.
- **MySQL upserts.** `ON DUPLICATE KEY UPDATE` has no WHERE, so the update rule is part of each assignment, and an assignment runs on the row as the ones before it left it. An assignment to a column the rule reads has to come last, or compilation throws `RowScopeError`.
- **`ability` as a function** is called while a query compiles. If it returns nothing, compilation throws `RowScopeError`. A compiled query on that instance compiles again at every call.
- `UPDATE` and `DELETE` still need a WHERE or `.allRows()`; the CASL predicate does not count as one.
- **Field-level permit/forbid** (`permittedFieldsOf` → prune SELECT columns / UPDATE SET keys) is not supported: it needs schema awareness the plugin layer doesn't carry.
- **Supported ucast operators:** `eq`, `ne`, `in`, `nin`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `not`. Rules using `regex`, `exists`, `elemMatch`, `all`, or `size` throw `UnsupportedCaslOperatorError` at compile time rather than silently skipping.
- A view that reads a table in `subjects` is handled as for `multiTenant` (see [Views and row scoping](./multi-tenant.md#views-and-row-scoping)).

### Without the plugin — utility path

If you'd rather opt in per query, `caslToSumakWhere` converts the current `Ability` into an `Expression<boolean>` you can drop straight into `.where(...)`:

<!-- docs:setup
import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const { can, build } = new AbilityBuilder(createMongoAbility)
can("read", "Post", { published: true })
const ability = build()
const db = sumak({ dialect: pgDialect(), schema })
-->

```ts
import { caslToSumakWhere } from "sumak"

const readable = caslToSumakWhere({ ability, action: "read", subject: "Post" })

db.selectFrom("posts")
  .select("id")
  .where(() => readable)
  .toSQL()
// SELECT "id" FROM "posts" WHERE ("published" = $1)
// params: [true]
```

Same converter under the hood, no plugin state, nothing to register — useful for ad-hoc admin queries or when you want an explicit authz-on/authz-off split.

### Ordering with `multiTenant`

Register `caslAuthz` **before** `multiTenant`. The resulting SQL is `WHERE casl_where AND tenant_id = ?` — authz filters rows first, tenancy narrows further. Reversing the order still produces semantically equivalent SQL (AND commutes), but the intuitive layering is lost. The two plugins use independent idempotency flags so neither blocks the other on the recursive subquery pass.
