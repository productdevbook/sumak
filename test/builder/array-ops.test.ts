import { describe, expect, it } from "vitest"

import type { ArrayExprNode, SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { array, arrayContainedBy, arrayContains, arrayOverlaps } from "../../src/pg.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { column } from "../../src/query/expression.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      posts: {
        id: serial().primaryKey(),
        title: text().notNull(),
        tags: text().notNull(),
      },
    },
  }),
})

const tags = column<string[]>("tags")

describe("PG array operators", () => {
  it("@> (arrayContains)", () => {
    const q = db
      .selectFrom("posts")
      .select("id")
      .where(() => arrayContains(tags, array(["sql", "typescript"])))
      .toSQL()
    expect(q.sql).toContain("@>")
  })

  it("<@ (arrayContainedBy)", () => {
    const q = db
      .selectFrom("posts")
      .select("id")
      .where(() => arrayContainedBy(tags, array(["sql", "typescript", "rust"])))
      .toSQL()
    expect(q.sql).toContain("<@")
  })

  it("&& (arrayOverlaps)", () => {
    const q = db
      .selectFrom("posts")
      .select("id")
      .where(() => arrayOverlaps(tags, array(["sql"])))
      .toSQL()
    expect(q.sql).toContain("&&")
  })
})

describe("ARRAY[...] dialect guards", () => {
  const arrNode: ArrayExprNode = {
    type: "array_expr",
    elements: [
      { type: "literal", value: 1 },
      { type: "literal", value: 2 },
    ],
  }
  const select: SelectNode = {
    ...createSelectNode(),
    from: tableRef("t"),
    columns: [arrNode],
  }

  it("PG emits ARRAY[1, 2]", () => {
    const r = new PgPrinter().print(select)
    expect(r.sql).toContain("ARRAY[")
  })

  it("MySQL throws", () => {
    expect(() => new MysqlPrinter().print(select)).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite throws", () => {
    expect(() => new SqlitePrinter().print(select)).toThrow(UnsupportedDialectFeatureError)
  })
})
