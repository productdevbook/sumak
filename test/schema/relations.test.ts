import { describe, expect, expectTypeOf, it } from "vitest"

import { generateDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidSchemaError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { relationsOf } from "../../src/schema/relations.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const tables = {
  users: {
    id: serial().primaryKey(),
    email: text().notNull().unique(),
    name: text(),
    managerId: integer(),
  },
  posts: { id: serial().primaryKey(), userId: integer().notNull(), authorEmail: text() },
  seats: defineTable(
    "seats",
    { room: integer().notNull(), place: integer().notNull(), code: text(), row: text() },
    { constraints: { primaryKey: ["room", "place"], uniques: [{ columns: ["code", "row"] }] } },
  ),
  bookings: {
    id: serial().primaryKey(),
    room: integer().notNull(),
    place: integer().notNull(),
    code: text(),
    row: text(),
  },
}

const schema = defineSchema({
  tables,
  relations: ({ one, many }) => ({
    users: {
      posts: many("posts", { from: "id", to: "userId" }),
      manager: one("users", { from: "managerId", to: "id" }),
    },
    posts: {
      author: one("users", { from: "userId", to: "id" }),
      writer: one("users", { from: "authorEmail", to: "email" }),
    },
    bookings: {
      seat: one("seats", { from: ["place", "room"], to: ["place", "room"] }),
      bySlot: one("seats", { from: ["code", "row"], to: ["code", "row"] }),
    },
  }),
})

describe("relations of defineSchema()", () => {
  it("keeps the relations by source table and name", () => {
    expect(relationsOf(schema)).toMatchObject({
      users: {
        posts: { kind: "many", table: "posts", from: ["id"], to: ["userId"] },
        manager: { kind: "one", table: "users", from: ["managerId"], to: ["id"] },
      },
      bookings: { seat: { from: ["place", "room"], to: ["place", "room"] } },
    })
    expect(Object.isFrozen(relationsOf(schema).users)).toBe(true)
    expect(relationsOf(defineSchema({ tables }))).toEqual({})
  })

  it("carries the relations through every chained method", () => {
    const chained = schema
      .views(({ db }) => ({ names: db.selectFrom("users").select("name") }))
      .functions(() => ({}))
      .triggers(() => [])
      .rls({ posts: "enable" })
      .policies(() => [])
    expect(relationsOf(chained)).toBe(relationsOf(schema))
    expectTypeOf(chained.__relations).toEqualTypeOf(schema.__relations)
  })

  it("changes nothing in the diff, the DDL or what the other tools read", () => {
    const plain = defineSchema({ tables })
    expect(diffSchemas(plain, schema)).toEqual([])
    expect(diffSchemas(schema, plain)).toEqual([])
    const ddlOf = (s: any) => generateDDL(sumak({ dialect: pgDialect(), schema: s }))
    expect(ddlOf(schema)).toEqual(ddlOf(plain))
    expect(schema.normalized).toEqual(plain.normalized)
    expect(schema.objects).toEqual(plain.objects)
  })

  const refused = (define: () => unknown, message: RegExp) => {
    expect(define).toThrow(InvalidSchemaError)
    expect(define).toThrow(message)
  }

  it("refuses an unknown source table", () => {
    refused(
      () =>
        defineSchema({
          tables,
          // @ts-expect-error not a table
          relations: ({ many }) => ({
            nope: { posts: many("posts", { from: "id", to: "userId" }) },
          }),
        }),
      /relations of "nope"/,
    )
  })

  it("refuses an unknown target table", () => {
    refused(
      () =>
        defineSchema({
          tables,
          relations: ({ many }) => ({
            // @ts-expect-error not a table
            users: { posts: many("nope", { from: "id", to: "userId" }) },
          }),
        }),
      /is to table "nope"/,
    )
  })

  it("refuses an unknown from", () => {
    refused(
      () =>
        defineSchema({
          tables,
          // @ts-expect-error not a column of users
          relations: ({ many }) => ({
            users: { posts: many("posts", { from: "uid", to: "userId" }) },
          }),
        }),
      /names column "uid", which is not in "users"/,
    )
    refused(
      () =>
        defineSchema({
          tables,
          // @ts-expect-error one of the list is not a column of bookings
          relations: ({ one }) => ({
            bookings: { seat: one("seats", { from: ["room", "x"], to: ["room", "place"] }) },
          }),
        }),
      /names column "x"/,
    )
  })

  it("refuses an unknown to", () => {
    refused(
      () =>
        defineSchema({
          tables,
          // @ts-expect-error not a column of posts
          relations: ({ many }) => ({ users: { posts: many("posts", { from: "id", to: "uid" }) } }),
        }),
      /names column "uid", which is not in "posts"/,
    )
  })

  it("refuses lists of unequal length", () => {
    refused(
      () =>
        defineSchema({
          tables,
          relations: ({ one }) => ({
            // @ts-expect-error two columns for one
            bookings: { seat: one("seats", { from: ["room"], to: ["room", "place"] }) },
          }),
        }),
      /the same length/,
    )
  })

  it("refuses a relation with the name of a column", () => {
    refused(
      () =>
        defineSchema({
          tables,
          relations: ({ many }) => ({
            users: { name: many("posts", { from: "id", to: "userId" }) },
          }),
        }),
      /has the name of a column of "users"/,
    )
  })

  it("refuses one() to columns that do not identify a row", () => {
    const to = (define: (h: any) => unknown) => () =>
      defineSchema({ tables, relations: define as never })
    const message = /not its primary key, a unique column or a unique constraint/
    refused(
      to(({ one }) => ({ users: { post: one("posts", { from: "id", to: "userId" }) } })),
      message,
    )
    refused(
      to(({ one }) => ({ bookings: { seat: one("seats", { from: "room", to: "room" }) } })),
      message,
    )
  })

  it("refuses what is not a relation", () => {
    refused(() => defineSchema({ tables, relations: (() => {}) as never }), /return missing/)
    refused(
      () => defineSchema({ tables, relations: (() => ({ users: { posts: {} } })) as never }),
      /must be a one\(\.\.\.\) or many\(\.\.\.\) value/,
    )
  })
})
