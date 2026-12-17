import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { array, arrayContainedBy, arrayContains, arrayOverlaps } from "../../src/pg.ts"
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
