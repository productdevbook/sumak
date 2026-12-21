import { describe, expect, it } from "vitest"

import { CreateViewBuilder } from "../../src/builder/ddl/create-view.ts"
import { arg, createFunction } from "../../src/builder/ddl/function.ts"
import { compileDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidArgumentError } from "../../src/errors.ts"
import { coalesce } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })

describe("CREATE VIEW ... AS raw SQL", () => {
  it("prints the SQL as written", () => {
    const node = new CreateViewBuilder("open_orders")
      .asSql(sql`SELECT id FROM orders WHERE status = 'open'`)
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toBe(`CREATE VIEW "open_orders" AS SELECT id FROM orders WHERE status = 'open'`)
    expect(q.params).toEqual([])
  })

  it("keeps the schema qualifier and the materialized flag", () => {
    const node = new CreateViewBuilder("v", "app")
      .materialized()
      .asSql(sql`SELECT 1 AS a`)
      .build()
    expect(compileDDL(db, node).sql).toBe(`CREATE MATERIALIZED VIEW "app"."v" AS SELECT 1 AS a`)
  })

  it("prints names and expressions embedded in the template", () => {
    const node = new CreateViewBuilder("v")
      .asSql(sql`SELECT ${coalesce(sql.ref("a"), sql.lit(0))} FROM ${sql.id("app", "t")}`)
      .build()
    expect(compileDDL(db, node).sql).toBe(
      'CREATE VIEW "v" AS SELECT COALESCE("a", 0) FROM "app"."t"',
    )
  })

  it("refuses an expression that is not a sql template", () => {
    expect(() => new CreateViewBuilder("v").asSql({ type: "literal", value: 1 } as never)).toThrow(
      InvalidArgumentError,
    )
  })

  it("is accepted by defineSchema", () => {
    const view = new CreateViewBuilder("v").asSql(sql`SELECT 1 AS a`).build()
    const schema = defineSchema({ tables: { t: { id: serial() } }, views: { v: view } })
    expect(schema.objects.views["v"]).toEqual(view)
  })
})

describe("CREATE FUNCTION with a raw body", () => {
  it("prints the text verbatim between dollar quotes", () => {
    const fn = createFunction("inc")
      .args({ x: arg("integer") })
      .returns("integer")
      .languageSql()
      .immutable()
      .rawBody(" SELECT x + 1 ")
      .build()
    expect(compileDDL(db, fn.node).sql).toBe(
      'CREATE FUNCTION "inc"("x" integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT x + 1 $$',
    )
  })

  it("picks a tag that the body does not contain", () => {
    const fn = createFunction("f")
      .returns("text")
      .languagePlpgsql()
      .rawBody("BEGIN RETURN $$ x $$; END")
      .build()
    expect(compileDDL(db, fn.node).sql).toBe(
      'CREATE FUNCTION "f"() RETURNS text LANGUAGE plpgsql AS $sumak0$BEGIN RETURN $$ x $$; END$sumak0$',
    )
  })
})
