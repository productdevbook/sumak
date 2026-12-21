import { describe, expect, expectTypeOf, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { softDelete } from "../../src/index.ts"
import type { InferRow } from "../../src/index.ts"
import { count } from "../../src/pg.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), age: integer(), note: text() },
    posts: { id: serial().primaryKey(), userId: integer().notNull(), live: boolean() },
  },
})
const db = sumak({
  dialect: pgDialect({ version: 17 }),
  schema,
  plugins: [softDelete({ tables: ["posts"], column: "live", flag: "boolean" })],
})
const users = db.selectFrom("users").select("id", "name", "age")

describe("InferRow", () => {
  it("is the row of a select, its joins and its aliased expressions", () => {
    expectTypeOf<InferRow<typeof users>>().toEqualTypeOf<{
      id: number
      name: string
      age: number | null
    }>()
    const joined = db
      .selectFrom("users")
      .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .select(({ users, posts }) => ({ who: users.name, post: posts.id, n: count() }))
    expectTypeOf<InferRow<typeof joined>>().toEqualTypeOf<{
      who: string
      post: number | null
      n: number
    }>()
  })

  it("is the row of a write with returning()", () => {
    const inserted = db.insertInto("users").values({ name: "a" }).returning("id")
    const updated = db.update("users").set({ age: 1 }).allRows().returning("name")
    const deleted = db.deleteFrom("users").allRows().returningAll()
    const merged = db
      .mergeInto("users")
      .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .whenMatched()
      .delete()
      .returning(({ users }) => ({ id: users.id }))
    const soft = db.softDelete("posts").allRows().returning("id")
    expectTypeOf<InferRow<typeof inserted>>().toEqualTypeOf<{ id: number }>()
    expectTypeOf<InferRow<typeof updated>>().toEqualTypeOf<{ name: string }>()
    expectTypeOf<InferRow<typeof deleted>>().toEqualTypeOf<{
      id: number
      name: string
      age: number | null
      note: string | null
    }>()
    expectTypeOf<InferRow<typeof merged>>().toEqualTypeOf<{ id: number }>()
    expectTypeOf<InferRow<typeof soft>>().toEqualTypeOf<{ id: number }>()
  })

  it("is the row of a named query, a raw statement and a compiled query", () => {
    const named = users.as("u")
    const raw = db.raw<{ v: string }>`SELECT version() AS v`
    const compiled = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(placeholder("id")))
      .toCompiled<{ id: number }>()
    expectTypeOf<InferRow<typeof named>>().toEqualTypeOf<InferRow<typeof users>>()
    expectTypeOf<InferRow<typeof raw>>().toEqualTypeOf<{ v: string }>()
    expectTypeOf<InferRow<typeof compiled>>().toEqualTypeOf<{ id: number }>()
  })

  it("refuses any other type", () => {
    const write = db.update("users").set({ age: 1 }).allRows()
    // @ts-expect-error a write without returning() has no row
    const a: InferRow<typeof write> = { id: 1 }
    // @ts-expect-error a string is not a query
    const b: InferRow<string> = "x"
    // @ts-expect-error an object is not a query
    const c: InferRow<{ id: number }> = { id: 1 }
    expect([a, b, c]).toHaveLength(3)
  })
})

describe("$narrowType, $notNull and $castTo", () => {
  it("$narrowType narrows the named columns only", () => {
    const q = users.$narrowType<{ age: 18 | 21; name: "Ada" }>()
    expectTypeOf<InferRow<typeof q>>().toEqualTypeOf<{ id: number; name: "Ada"; age: 18 | 21 }>()
    // @ts-expect-error wider than number | null
    users.$narrowType<{ age: number | string | null }>()
    // @ts-expect-error not a column of the row
    users.$narrowType<{ note: string }>()
  })

  it("$notNull drops null from the named columns only", () => {
    const q = db.selectFrom("users").select("age", "note").$notNull<"age">()
    expectTypeOf<InferRow<typeof q>>().toEqualTypeOf<{ age: number; note: string | null }>()
    // @ts-expect-error not a column of the row
    users.$notNull<"note">()
  })

  it("$castTo replaces the row", () => {
    const q = users.$castTo<{ anything: Date }>()
    expectTypeOf<InferRow<typeof q>>().toEqualTypeOf<{ anything: Date }>()
  })

  it("none of them changes the SQL, on selects and on every write", () => {
    const writes = [
      db.insertInto("users").values({ name: "a" }).returning("id", "age"),
      db.update("users").set({ age: 1 }).allRows().returning("id", "age"),
      db.deleteFrom("users").allRows().returning("id", "age"),
    ] as const
    const [inserted, updated, deleted] = writes
    const merged = db
      .mergeInto("users")
      .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .whenMatched()
      .delete()
      .returning("name", "age")
    const soft = db.softDelete("posts").allRows().returning("id", "live")
    const pairs = [
      [users, users.$narrowType<{ age: 1 }>(), users.$notNull<"age">(), users.$castTo<{}>()],
      [
        inserted,
        inserted.$narrowType<{ age: 1 }>(),
        inserted.$notNull<"age">(),
        inserted.$castTo<{}>(),
      ],
      [
        updated,
        updated.$narrowType<{ age: 1 }>(),
        updated.$notNull<"age">(),
        updated.$castTo<{}>(),
      ],
      [
        deleted,
        deleted.$narrowType<{ age: 1 }>(),
        deleted.$notNull<"age">(),
        deleted.$castTo<{}>(),
      ],
      [merged, merged.$narrowType<{ age: 1 }>(), merged.$notNull<"age">(), merged.$castTo<{}>()],
      [soft, soft.$narrowType<{ live: true }>(), soft.$notNull<"live">(), soft.$castTo<{}>()],
    ]
    for (const [before, ...after] of pairs) {
      for (const q of after) expect(q.toSQL()).toEqual(before!.toSQL())
    }
    const narrowed = deleted.$notNull<"age">()
    expectTypeOf<InferRow<typeof narrowed>>().toEqualTypeOf<{ id: number; age: number }>()
  })

  it("a write without returning() has no row to retype", () => {
    const write = db.update("users").set({ age: 1 }).allRows()
    // @ts-expect-error needs returning()
    write.$castTo<{ id: number }>()
    // @ts-expect-error needs returning()
    write.$notNull<"age">()
  })
})
