import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

// A compiled query fills its placeholders without printing anything, so the
// conversion the printer does on the way past never ran for those values. A
// `bigint` reaching `pg` or `mysql2` unconverted is rejected by the driver, so
// the two paths have to agree on what they hand over.

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: { id: serial().primaryKey(), name: text().notNull(), balance: integer().notNull() },
    },
  }),
})

describe("a compiled query converts its parameters like the printer does", () => {
  it("turns a bigint into its decimal string", () => {
    const compiled = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(placeholder("id")))
      .toCompiled<{ id: bigint }>()

    const out = compiled({ id: 9007199254740993n })
    expect(out.params).toEqual(["9007199254740993"])
    expect(out.params.every((p) => typeof p !== "bigint")).toBe(true)
  })

  it("agrees with the uncompiled path", () => {
    const value = 9007199254740993n

    const compiled = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(placeholder("id")))
      .toCompiled<{ id: bigint }>()({ id: value })

    const direct = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(value as never))
      .toSQL()

    expect(compiled.sql).toBe(direct.sql)
    expect(compiled.params).toEqual(direct.params)
  })

  it("leaves other values alone", () => {
    const compiled = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq(placeholder("name")))
      .toCompiled<{ name: string }>()

    expect(compiled({ name: "ada" }).params).toEqual(["ada"])
  })
})
