import { describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

// sumak({ schema }) takes a defineSchema() value, and a table entry has two shapes:
//   1. raw columns map           { users: { id: serial(), ... } }
//   2. defineTable wrapper       { users: defineTable("users", {...}) }
// Regardless of input, the table type keys on the map key and maps column builders through their
// __select / __insert / __update phantom fields. These assertions lock that inference in.

describe("sumak() — schema config inference", () => {
  it("raw columns map: column types survive to the builder layer", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
            age: integer(),
          },
        },
      }),
    })

    const q = db.selectFrom("users").where(({ users }) => {
      expectTypeOf(users.id.eq).toBeFunction()
      expectTypeOf(users.name.eq).toBeFunction()
      expectTypeOf(users.age.isNull).toBeFunction()
      return users.id.eq(1)
    })

    expectTypeOf(q.selectAll().many).returns.resolves.toEqualTypeOf<
      { id: number; name: string; age: number | null }[]
    >()
    expectTypeOf(db.dialectName()).toEqualTypeOf<"pg">()
  })

  it("defineTable wrapper: the table key is the map key, not the defineTable name", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          foo: defineTable("foo", {
            id: serial().primaryKey(),
            label: text().notNull(),
          }),
        },
      }),
    })
    db.selectFrom("foo").where(({ foo }) => foo.label.eq("x"))
    // @ts-expect-error the table key is "foo", not the defineTable name.
    db.selectFrom("bar")
  })

  it("raw and defineTable entries mix in one schema", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
          },
          orders: defineTable(
            "orders",
            { id: serial().primaryKey(), userId: integer().notNull() },
            {
              constraints: {
                foreignKeys: [
                  {
                    columns: ["userId"],
                    references: { table: "users", columns: ["id"] },
                  },
                ],
              },
            },
          ),
        },
      }),
    })
    db.selectFrom("users").where(({ users }) => users.name.eq("a"))
    db.selectFrom("orders").where(({ orders }) => orders.userId.eq(1))
    // @ts-expect-error unknown table.
    db.selectFrom("missing")
  })

  it("tables is no longer an input: the schema is", () => {
    const tables = { users: { id: serial().primaryKey() } }
    // @ts-expect-error a plain tables record is not accepted; wrap it in defineSchema()
    expect(() => sumak({ dialect: pgDialect(), tables })).toThrow(/schema: defineSchema/)
    // @ts-expect-error neither is one passed as the schema
    expect(() => sumak({ dialect: pgDialect(), schema: tables })).toThrow(/schema: defineSchema/)
  })

  it("SumakConfig.onQuery: the listener type matches the QueryEvent union", () => {
    sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
      onQuery: (event) => {
        if (event.phase === "start") {
          expectTypeOf(event.sql).toEqualTypeOf<string>()
          // @ts-expect-error durationMs is only on end/error events.
          void event.durationMs
        } else if (event.phase === "end") {
          expectTypeOf(event.durationMs).toEqualTypeOf<number>()
          expectTypeOf(event.rowCount).toEqualTypeOf<number | undefined>()
        } else {
          expectTypeOf(event.error).toEqualTypeOf<unknown>()
        }
      },
    })
  })
})
