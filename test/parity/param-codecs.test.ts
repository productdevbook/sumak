import { describe, it } from "vitest"

import { bigint, boolean, jsonb, serial, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { assertParity } from "../helpers/parity.ts"

const schema = defineSchema({
  tables: {
    events: {
      id: serial().primaryKey(),
      ok: boolean(),
      at: timestamp(),
      big: bigint(),
      doc: jsonb(),
    },
  },
})

const insert = (values: Record<string, unknown>) => (db: any) =>
  db.insertInto("events").values(values)

describe("parity: the parameters each dialect receives", () => {
  it("boolean", () => {
    assertParity(insert({ ok: true }), schema, {
      pg: { sql: 'INSERT INTO "events" ("ok") VALUES ($1)', params: [true] },
      mysql: { sql: "INSERT INTO `events` (`ok`) VALUES (?)", params: [true] },
      sqlite: { sql: 'INSERT INTO "events" ("ok") VALUES (?)', params: [1] },
      mssql: { sql: "INSERT INTO [events] ([ok]) VALUES (@p0)", params: [true] },
    })
  })

  it("Date, as UTC text and never the engine's default string", () => {
    assertParity(insert({ at: new Date(0) }), schema, {
      pg: { sql: 'INSERT INTO "events" ("at") VALUES ($1)', params: ["1970-01-01T00:00:00.000Z"] },
      mysql: {
        sql: "INSERT INTO `events` (`at`) VALUES (?)",
        params: ["1970-01-01 00:00:00.000"],
      },
      sqlite: {
        sql: 'INSERT INTO "events" ("at") VALUES (?)',
        params: ["1970-01-01T00:00:00.000Z"],
      },
      mssql: {
        sql: "INSERT INTO [events] ([at]) VALUES (@p0)",
        params: ["1970-01-01T00:00:00.000"],
      },
    })
  })

  it("bigint beyond 2^53", () => {
    assertParity(insert({ big: 9007199254740993n }), schema, {
      pg: { sql: 'INSERT INTO "events" ("big") VALUES ($1)', params: ["9007199254740993"] },
      mysql: { sql: "INSERT INTO `events` (`big`) VALUES (?)", params: ["9007199254740993"] },
      sqlite: { sql: 'INSERT INTO "events" ("big") VALUES (?)', params: ["9007199254740993"] },
      mssql: { sql: "INSERT INTO [events] ([big]) VALUES (@p0)", params: ["9007199254740993"] },
    })
  })

  it("object", () => {
    assertParity(insert({ doc: { a: 1 } }), schema, {
      pg: { sql: 'INSERT INTO "events" ("doc") VALUES ($1)', params: ['{"a":1}'] },
      mysql: { sql: "INSERT INTO `events` (`doc`) VALUES (?)", params: ['{"a":1}'] },
      sqlite: { sql: 'INSERT INTO "events" ("doc") VALUES (?)', params: ['{"a":1}'] },
      mssql: { sql: "INSERT INTO [events] ([doc]) VALUES (@p0)", params: ['{"a":1}'] },
    })
  })

  it("array", () => {
    assertParity(insert({ doc: [1, { b: 2 }] }), schema, {
      pg: { sql: 'INSERT INTO "events" ("doc") VALUES ($1)', params: ['[1,{"b":2}]'] },
      mysql: { sql: "INSERT INTO `events` (`doc`) VALUES (?)", params: ['[1,{"b":2}]'] },
      sqlite: { sql: 'INSERT INTO "events" ("doc") VALUES (?)', params: ['[1,{"b":2}]'] },
      mssql: { sql: "INSERT INTO [events] ([doc]) VALUES (@p0)", params: ['[1,{"b":2}]'] },
    })
  })

  it("values with no column behind them", () => {
    assertParity(
      (db) =>
        db
          .selectFrom("events")
          .select("id")
          .where(({ events }: any) => events.id.eq(1)),
      schema,
      {
        pg: { sql: 'SELECT "id" FROM "events" WHERE ("id" = $1)', params: [1] },
        sqlite: { sql: 'SELECT "id" FROM "events" WHERE ("id" = ?)', params: [1] },
      },
    )
  })
})
