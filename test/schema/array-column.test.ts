import { describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidSchemaError, UnsafeInputError } from "../../src/errors.ts"
import { customType, integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type {
  InferInsertModel,
  InferSelectModel,
  InferUpdateModel,
} from "../../src/schema/types.ts"
import { sumak } from "../../src/sumak.ts"
import { validateDataType } from "../../src/utils/security.ts"

describe("column.array()", () => {
  it("prints the element type with one pair of brackets per dimension", () => {
    expect(text().array()._def.dataType).toBe("text[]")
    expect(text().array(1)._def.dataType).toBe("text[]")
    expect(integer().array(2)._def.dataType).toBe("integer[][]")
    expect(integer().array(6)._def.dataType).toBe("integer[][][][][][]")
    expect(text().array(2)._def.arrayDims).toBe(2)
  })

  it("keeps the column's own flags and the rest of the chain", () => {
    const col = text().notNull().array().unique().name("tag_names")
    expect(col._def.isNotNull).toBe(true)
    expect(col._def.isUnique).toBe(true)
    expect(col._def.name).toBe("tag_names")
    expect(col._def.dataType).toBe("text[]")
  })

  it("is a dimension from 1 to 6", () => {
    for (const bad of [0, 7, 1.5, -1, Number.NaN]) {
      expect(() => text().array(bad as never)).toThrow(InvalidSchemaError)
    }
    expect(() => text().array(0 as never)).toThrow(
      "array(): the dimensions must be an integer from 1 to 6",
    )
  })

  it("refuses a second call and a serial column", () => {
    expect(() => text().array().array()).toThrow(InvalidSchemaError)
    expect(() => text().array().array()).toThrow("already an array")
    expect(() => serial().array()).toThrow("serial cannot be an array")
    expect(() => integer().generatedAlwaysAsIdentity().array()).toThrow(
      "an identity column cannot be an array",
    )
  })

  it("an array of a custom type changes only its PostgreSQL name", () => {
    const citext = customType<{ data: string }>({
      dataType: { pg: "citext", mysql: "varchar(255)" },
    })
    const col = citext().array(2)
    expect(col._def.dataType).toBe("citext[][]")
    expect(col._def.dialectTypes).toEqual({ pg: "citext[][]" })
  })

  it("a codec of the element runs on every element", () => {
    const col = timestamp().array()
    const encoded = col._def.codec!.encode(
      [new Date("2024-01-02T03:04:05.000Z"), null] as never,
      "pg",
    )
    expect((encoded as unknown as { kind: string }).kind).toBe("array")
    expect((encoded as unknown as { value: unknown }).value).toEqual([
      "2024-01-02T03:04:05.000Z",
      null,
    ])
    expect(col._def.codec!.decode(["2024-01-02 03:04:05"], "pg")).toEqual([
      new Date("2024-01-02T03:04:05.000Z"),
    ])
  })
})

describe("array types in DDL are checked", () => {
  it("accepts up to six pairs of brackets", () => {
    expect(() => validateDataType("integer[][][][][][]")).not.toThrow()
    expect(() => validateDataType("integer[][][][][][][]")).toThrow(UnsafeInputError)
    expect(() => validateDataType("integer[]x")).toThrow(UnsafeInputError)
  })
})

describe("the type of an array column", () => {
  const table = {
    id: serial().primaryKey(),
    tags: text().notNull().array(),
    grid: integer().notNull().array(2),
    loose: text().array(),
    maybe: integer().array().notNull(),
    withDefault: text().notNull().array().defaultTo(["a"]),
  }
  type Row = InferSelectModel<typeof table>

  it("is T[] for a NOT NULL column and nests once per dimension", () => {
    expectTypeOf<Row["tags"]>().toEqualTypeOf<string[]>()
    expectTypeOf<Row["grid"]>().toEqualTypeOf<number[][]>()
  })

  it("an element is null where the column is nullable", () => {
    expectTypeOf<Row["loose"]>().toEqualTypeOf<(string | null)[] | null>()
    expectTypeOf<Row["maybe"]>().toEqualTypeOf<(number | null)[]>()
  })

  it("insert needs a NOT NULL array unless it has a default; update is optional", () => {
    type Insert = InferInsertModel<typeof table>
    type Update = InferUpdateModel<typeof table>
    const ok: Insert = { tags: ["a"], grid: [[1]], maybe: [1, null] }
    // @ts-expect-error tags is required
    const missing: Insert = { grid: [[1]], maybe: [] }
    // @ts-expect-error a number is not a string element
    const wrong: Insert = { tags: [1], grid: [[1]], maybe: [] }
    // @ts-expect-error a flat array is not two dimensions
    const flat: Insert = { tags: ["a"], grid: [1], maybe: [] }
    const update: Update = { tags: ["b"], loose: null }
    // @ts-expect-error a NOT NULL array is not null
    const nulled: Update = { tags: null }
    expect([ok, missing, wrong, flat, update, nulled]).toHaveLength(6)
  })

  it("a query selects the array typed", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: { t: table } }) })
    const q = db.selectFrom("t").select("tags", "grid")
    expectTypeOf<Awaited<ReturnType<typeof q.many>>[number]>().toEqualTypeOf<{
      tags: string[]
      grid: number[][]
    }>()
  })
})

describe("an array column in a query", () => {
  const schema = defineSchema({
    casing: "snake_case",
    tables: { posts: { id: serial().primaryKey(), tagList: text().notNull().array() } },
  })
  const db = sumak({ dialect: pgDialect(), schema })

  it("writes the array as one parameter under the database name", () => {
    const q = db
      .insertInto("posts")
      .values({ tagList: ["a", "b"] })
      .toSQL()
    expect(q.sql).toBe('INSERT INTO "posts" ("tag_list") VALUES ($1)')
    expect(q.params).toEqual([["a", "b"]])
  })

  it("compares with an array", () => {
    const q = db
      .selectFrom("posts")
      .select("id")
      .where(({ posts }) => posts.tagList.eq(["x"]))
      .toSQL()
    expect(q.sql).toBe('SELECT "id" FROM "posts" WHERE ("tag_list" = $1)')
    expect(q.params).toEqual([["x"]])
  })

  it("an element the allow-list refuses throws", () => {
    expect(() =>
      db
        .insertInto("posts")
        .values({ tagList: [{}] as never })
        .toSQL(),
    ).toThrow(/unsupported/)
    expect(() =>
      db
        .insertInto("posts")
        .values({ tagList: "a" as never })
        .toSQL(),
    ).toThrow('"posts.tagList" takes an array')
  })
})
