import { describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      userName: text().notNull(),
      createdAt: timestamp(),
      nickName: text().name("nick"),
      orgId: integer(),
    },
  },
})
const db = sumak({ dialect: pgDialect(), schema })

describe("casing and .name() leave the types on keys", () => {
  it("a select row is keyed by the TypeScript key", () => {
    const q = db.selectFrom("users").select("userName", "createdAt", "nickName")
    expectTypeOf<Awaited<ReturnType<typeof q.many>>[number]>().toEqualTypeOf<{
      userName: string
      createdAt: Date | null
      nickName: string | null
    }>()
  })

  it("the database name is not a column", () => {
    // @ts-expect-error user_name is the database name, not the key
    expect(() => db.selectFrom("users").select("user_name")).toThrow("not a column")
    // @ts-expect-error nick is the database name, not the key
    expect(() => db.selectFrom("users").select("nick")).toThrow("not a column")
  })

  it("an insert row takes keys", () => {
    db.insertInto("users").values({ userName: "a", nickName: "n", orgId: 1 })
    expect(() =>
      // @ts-expect-error the database name is not a key
      db.insertInto("users").values({ user_name: "a" }),
    ).toThrow("not a column")
  })

  it("the scope holds keys", () => {
    expect(() =>
      db.selectFrom("users").where(({ users }) => {
        expectTypeOf(users.createdAt).not.toBeAny()
        // @ts-expect-error created_at is not a key
        users.created_at
        return users.orgId.eq(1)
      }),
    ).toThrow("not a column")
  })
})
