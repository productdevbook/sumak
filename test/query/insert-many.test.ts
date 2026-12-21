import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BatchStatement, Driver, Row } from "../../src/driver/types.ts"
import {
  InvalidArgumentError,
  NoReturningError,
  ParameterLimitError,
  RowScopeError,
} from "../../src/errors.ts"
import { caslAuthz, multiTenant, sql } from "../../src/index.ts"
import type { SumakConfig } from "../../src/index.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
    orders: { id: serial().primaryKey(), note: text().notNull(), tenant_id: integer().notNull() },
    tokens: {
      id: integer().notNull(),
      code: text()
        .notNull()
        .$defaultFn(() => `code-${++codes}`),
    },
  },
})
let codes = 0

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
}

interface Sent {
  readonly sql: string
  readonly params: readonly unknown[]
}

type Config = Partial<Pick<SumakConfig<typeof schema>, "plugins" | "maxParameters">>

function setup<D extends SQLDialect>(
  dialect: D,
  config: Config = {},
  over: { failAt?: number; batch?: boolean } = {},
) {
  const sent: Sent[] = []
  const batches: (readonly BatchStatement[])[] = []
  let inserts = 0
  let nextId = 0
  const insert = (sql: string): number => {
    if (!sql.startsWith("INSERT")) return 0
    if (over.failAt === inserts++) throw new Error("refused")
    return sql.split("VALUES")[1]!.split("), (").length
  }
  const base: Omit<Driver, "capabilities"> = {
    connection: "single",
    async query(sql, params) {
      sent.push({ sql, params })
      return Array.from({ length: insert(sql) }, (): Row => ({ id: ++nextId }))
    },
    async execute(sql, params) {
      sent.push({ sql, params })
      return { affected: insert(sql), insertId: 1 }
    },
  }
  if (over.batch) {
    base.batch = async (statements) => {
      batches.push(statements)
      return statements.map((s) => ({ affected: insert(s.sql) }))
    }
  }
  const db = sumak({
    dialect: dialects[dialect],
    schema,
    driver: mockDriver(dialect, base),
    ...config,
  })
  return { db, sent, batches, sql: () => sent.map((s) => s.sql) }
}

const people = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ name: `n${i}`, age: i }))
const rowsOf = (sent: readonly Sent[], perRow: number) =>
  sent.filter((s) => s.sql.startsWith("INSERT")).map((s) => s.params.length / perRow)

describe("db.insertMany()", () => {
  it.each([
    ["pg", 'INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, $4)'],
    ["mysql", "INSERT INTO `users` (`name`, `age`) VALUES (?, ?), (?, ?)"],
    ["sqlite", 'INSERT INTO "users" ("name", "age") VALUES (?, ?), (?, ?)'],
    ["mssql", "INSERT INTO [users] ([name], [age]) VALUES (@p0, @p1), (@p2, @p3)"],
  ] as const)("sends rows that fit as one statement of its own on %s", async (dialect, text) => {
    const { db, sent } = setup(dialect)
    expect(await db.insertMany("users", people(2)).exec()).toEqual({ affected: 2 })
    expect(sent).toEqual([{ sql: text, params: ["n0", 0, "n1", 1] }])
  })

  it("splits at the parameter limit, in one transaction", async () => {
    const { db, sent, sql } = setup("pg", { maxParameters: 7 })
    expect(await db.insertMany("users", people(10)).exec()).toEqual({ affected: 10 })
    expect(rowsOf(sent, 2)).toEqual([3, 3, 3, 1])
    expect([sql()[0], sql().at(-1)]).toEqual(["BEGIN", "COMMIT"])
    expect(sent.flatMap((s) => s.params)).toEqual(people(10).flatMap((p) => [p.name, p.age]))
  })

  it("takes the parameters of the driver into account", async () => {
    const driver: Driver = mockDriver(
      "pg",
      { connection: "single", query: async () => [], execute: async () => ({ affected: 1 }) },
      { maxParameters: 4 },
    )
    const seen: number[] = []
    const execute = driver.execute
    driver.execute = async (sql, params, options) => {
      if (params.length > 0) seen.push(params.length)
      return execute(sql, params, options)
    }
    await sumak({ dialect: pgDialect(), schema, driver }).insertMany("users", people(5)).exec()
    expect(seen).toEqual([4, 4, 2])
  })

  it("splits at chunkSize, which cannot raise the limit", async () => {
    const small = setup("pg")
    await small.db.insertMany("users", people(5), { chunkSize: 2 }).exec()
    expect(rowsOf(small.sent, 2)).toEqual([2, 2, 1])
    const large = setup("pg", { maxParameters: 6 })
    await large.db.insertMany("users", people(5), { chunkSize: 100 }).exec()
    expect(rowsOf(large.sent, 2)).toEqual([3, 2])
  })

  it("never puts more than 1000 rows in a statement for SQL Server", async () => {
    const { db, sent } = setup("mssql")
    const rows = Array.from({ length: 2500 }, (_, i) => ({ name: `n${i}` }))
    expect(await db.insertMany("users", rows).exec()).toEqual({ affected: 2500 })
    expect(rowsOf(sent, 1)).toEqual([1000, 1000, 500])
  })

  it("counts the column a plugin adds", async () => {
    const { db, sent } = setup("pg", {
      maxParameters: 6,
      plugins: [multiTenant({ tables: ["orders"], tenantId: () => 3 })],
    })
    const rows = Array.from({ length: 5 }, (_, i) => ({ note: `o${i}` }) as never)
    await db.insertMany("orders", rows).exec()
    expect(rowsOf(sent, 2)).toEqual([3, 2])
    expect(sent[1]!.params).toEqual(["o0", 3, "o1", 3, "o2", 3])
  })

  it("splits further where some rows bind more than the ones measured", async () => {
    const { db, sent } = setup("pg", { maxParameters: 5 })
    const rows = people(4).map((p, i) =>
      i < 2 ? p : { ...p, age: sql<number>`${1}::int + ${2}::int + ${3}::int` },
    )
    expect(await db.insertMany("users", rows).exec()).toEqual({ affected: 4 })
    expect(sent.filter((s) => s.params.length > 5)).toEqual([])
  })

  it("gives a row that lacks a column its default", async () => {
    const { db, sent } = setup("pg", { maxParameters: 4 })
    await db.insertMany("users", [{ name: "a" }, { name: "b", age: 1 }, { name: "c" }]).exec()
    expect(sent[1]).toEqual({
      sql: 'INSERT INTO "users" ("name", "age") VALUES ($1, DEFAULT), ($2, $3)',
      params: ["a", "b", 1],
    })
    expect(sent[2]!.params).toEqual(["c"])
  })

  it("calls $defaultFn once for each row", async () => {
    codes = 0
    const { db, sent } = setup("pg", { maxParameters: 4 })
    await db.insertMany("tokens", [{ id: 1 }, { id: 2 }, { id: 3 }]).exec()
    expect(sent.flatMap((s) => s.params)).toEqual([1, "code-1", 2, "code-2", 3, "code-3"])
  })

  it("returns the rows of every statement in order", async () => {
    const { db, sql } = setup("pg", { maxParameters: 4 })
    const ids = await db.insertMany("users", people(5)).returning("id").many()
    expect(ids).toEqual([1, 2, 3, 4, 5].map((id) => ({ id })))
    expect(sql()[1]).toBe(
      'INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, $4) RETURNING "id"',
    )
    const counted = await db.insertMany("users", people(5)).returningAll().exec()
    expect(counted).toEqual({ affected: 5 })
  })

  it("rolls back when a statement fails, and says which", async () => {
    const { db, sql } = setup("pg", { maxParameters: 4 }, { failAt: 1 })
    await expect(db.insertMany("users", people(5)).exec()).rejects.toMatchObject({
      name: "DbError",
      batchIndex: 1,
    })
    expect(sql().at(-1)).toBe("ROLLBACK")
    expect(sql()).toHaveLength(4)
  })

  it("is one savepoint inside a transaction", async () => {
    const { db, sql } = setup("pg", { maxParameters: 4 })
    await db.transaction((trx) => trx.insertMany("users", people(3)).exec())
    expect(sql().filter((s) => !s.startsWith("INSERT"))).toEqual([
      "BEGIN",
      'SAVEPOINT "sumak_sp_1"',
      'RELEASE SAVEPOINT "sumak_sp_1"',
      "COMMIT",
    ])
  })

  it("goes through Driver.batch() once when there is one", async () => {
    const { db, sent, batches } = setup("pg", { maxParameters: 4 }, { batch: true })
    expect(await db.insertMany("users", people(5)).exec()).toEqual({ affected: 5 })
    expect(sent).toEqual([])
    expect(batches.map((b) => b.map((s) => s.params.length))).toEqual([[4, 4, 2]])
  })

  it("sends nothing for no rows", async () => {
    const { db, sent } = setup("pg")
    expect(await db.insertMany("users", []).exec()).toEqual({ affected: 0 })
    expect(await db.insertMany("users", []).returning("id").many()).toEqual([])
    expect(sent).toEqual([])
  })

  it("throws when one row alone is over the limit", async () => {
    const { db, sent } = setup("pg", { maxParameters: 1 })
    await expect(db.insertMany("users", people(3)).exec()).rejects.toBeInstanceOf(
      ParameterLimitError,
    )
    expect(sent).toEqual([])
  })

  it("needs returning() for many()", async () => {
    const { db, sent } = setup("pg")
    const insert = db.insertMany("users", people(1)) as unknown as { many(): Promise<unknown> }
    await expect(insert.many()).rejects.toBeInstanceOf(NoReturningError)
    expect(sent).toEqual([])
  })

  it.each([0, -1, 1.5, Number.NaN, "5"])("refuses chunkSize: %s", (chunkSize) => {
    const { db } = setup("pg")
    expect(() => db.insertMany("users", people(1), { chunkSize: chunkSize as number })).toThrow(
      InvalidArgumentError,
    )
  })
})

describe("db.insertMany() and the plugins that scope rows", () => {
  it("refuses a row of another tenant anywhere in the list, and sends nothing", async () => {
    const { db, sent } = setup("pg", {
      maxParameters: 4,
      plugins: [multiTenant({ tables: ["orders"], tenantId: 3 })],
    })
    const rows = [3, 3, 3, 3, 4].map((tenant_id) => ({ note: "o", tenant_id }))
    await expect(db.insertMany("orders", rows).exec()).rejects.toBeInstanceOf(RowScopeError)
    expect(sent).toEqual([])
  })

  it("is not checked by caslAuthz, which checks no INSERT", async () => {
    const { cannot, build } = new AbilityBuilder(createMongoAbility)
    cannot("create", "users")
    const plain = setup("pg")
    const { db, sent } = setup("pg", {
      plugins: [caslAuthz({ ability: build(), subjects: { users: "users" } })],
    })
    expect(await db.insertMany("users", people(3)).exec()).toEqual({ affected: 3 })
    await plain.db.insertMany("users", people(3)).exec()
    expect(sent).toEqual(plain.sent)
  })
})
