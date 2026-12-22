# Functions and Triggers

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

Database infrastructure written as typed code, so it lives in the repository
with everything else instead of in `.sql` files a deploy script has to remember
to run ([#91](https://github.com/productdevbook/sumak/issues/91)). The builders
come from `sumak/ddl`.

An expression body is one `RETURN`. The arguments arrive as expressions; `expr(x)` gives them the methods.

```ts
import { expr, sql } from "sumak"
import { arg, compileDDL, createFunction } from "sumak/ddl"

const computeTaxes = createFunction("compute_taxes")
  .args({ price: arg("numeric"), tax: arg("numeric", { default: sql.lit(0.2) }) })
  .returns("numeric")
  .languageSql()
  .body(({ price, tax }) => expr(price).mul(expr(tax).add(sql<number>`1`)))
  .build()

compileDDL(db, computeTaxes.node)
// CREATE FUNCTION "compute_taxes"("price" numeric, "tax" numeric DEFAULT 0.2) RETURNS numeric LANGUAGE sql AS $$ SELECT ("price" * ("tax" + 1)) $$

// Call it in a query
db.selectFrom("posts")
  .select(({ posts }) => ({ total: computeTaxes.call({ price: posts.views, tax: 0.18 }) }))
  .toSQL()
// SELECT compute_taxes("views", 0.18) AS "total" FROM "posts"
```

`.plpgsql()` gives the body branches, loops and variables:

```ts
import { expr, sql } from "sumak"
import { arg, compileDDL, createFunction } from "sumak/ddl"

const computeTotal = createFunction("compute_total")
  .args({ price: arg("integer"), quantity: arg("integer") })
  .returns("integer")
  .orReplace()
  .plpgsql((b, { price, quantity }) => {
    b.if(expr(quantity).lte(sql<number>`0`), (t) =>
      t.raise("exception", "quantity must be positive"),
    )
    b.return(expr(price).mul(quantity))
  })

compileDDL(db, computeTotal.buildNode())
// CREATE OR REPLACE FUNCTION "compute_total"("price" integer, "quantity" integer) RETURNS integer LANGUAGE plpgsql AS $$ BEGIN IF ("quantity" <= 0) THEN RAISE EXCEPTION 'quantity must be positive'; END IF; RETURN ("price" * "quantity"); END $$
```

The block covers `DECLARE`, assignment, `IF` / `ELSIF` / `ELSE`, `WHILE`, `FOR`
over a range or a query, bare `LOOP`, `EXIT` and `CONTINUE` with `WHEN`, `RAISE`
with `USING`, `PERFORM`, embedded statements, nested blocks, and `RETURN` /
`RETURN NEXT` / `RETURN QUERY`.

A trigger function gets the row plpgsql puts in scope:

```ts
import { column, expr, sql } from "sumak"
import { compileDDL, createFunction, createTrigger, triggerScope } from "sumak/ddl"

const row = triggerScope<{ id: number; name: string; price: number }>(["id", "name", "price"])

const guardPrice = createFunction("guard_price")
  .returns("trigger")
  .orReplace()
  .plpgsql((b) => {
    b.if(expr(row.new.price).lte(sql<number>`0`), (x) =>
      x.raise("exception", "price must be positive"),
    )
    b.return(column("new"))
  })

const trigger = createTrigger("products_guard")
  .on("products")
  .before("INSERT")
  .forEachRow()
  .executeFunction("guard_price")

compileDDL(db, guardPrice.buildNode())
// CREATE OR REPLACE FUNCTION "guard_price"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ("new"."price" <= 0) THEN RAISE EXCEPTION 'price must be positive'; END IF; RETURN "new"; END $$
compileDDL(db, trigger.build())
// CREATE TRIGGER "products_guard" BEFORE INSERT ON "products" FOR EACH ROW EXECUTE FUNCTION "guard_price"()
```

`row.new` / `row.old` are the row before and after, `row.op` is `TG_OP`, and `row.table`
/ `row.schema` are `TG_TABLE_NAME` / `TG_TABLE_SCHEMA`. They are emitted in lower
case because plpgsql folds unquoted identifiers down — a quoted `"NEW"` is a
different name and resolves to nothing.

In `defineSchema` the same builders become typed calls: `.functions(() => ({ priceWithTax: ... }))` gives `db.fn.priceWithTax({ net: posts.views })`, and `.triggers(...)` takes the function by its key. See [Schema as code](./schema-as-code.md#schema-as-code).

Things worth knowing:

- **Write literals as `sql<number>`0``, not `.lte(0)`.** A plain value is bound as a parameter, and inside `$$ … $$` a placeholder names one of the function's own arguments, so `quantity <= $1` would compare with the first argument. sumak refuses a parameter in an embedded _statement_; a parameter in an expression such as the `IF` condition above is **not** caught: use a `sql` literal there.
- A plpgsql body is a string literal to the outer parser, so a malformed body
  creates the function and fails when it is called. sumak's own tests run every
  function against a real engine for that reason, and yours should too.
- `.call()` takes every argument, also those that have a default.

Functions are PostgreSQL only: MySQL and SQL Server have functions with a grammar of
their own, and SQLite has none. Triggers work on every database, with the
statements in [`.body()`](./schema-as-code.md#other-dialects) instead of a function.
