import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { caslAuthz, multiTenant, softDelete } from "../../src/plugin/factories.ts"
import { integer, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

type AnyDb = any

const schema = defineSchema({
  tables: {
    orders: {
      id: integer().primaryKey(),
      tenantId: integer().notNull(),
      planId: integer().notNull(),
      deletedAt: timestamp(),
    },
    plans: { id: integer().primaryKey(), name: text().notNull() },
  },
})

const ability = (() => {
  const { can, build } = new AbilityBuilder(createMongoAbility)
  can("read", "Order", { tenantId: 7 })
  return build()
})()

const plugins = {
  multiTenant: [
    () => multiTenant({ tables: ["orders"], column: "tenantId", tenantId: () => 7 }),
    (q: string, at = 0) => `(${q}[tenantId] = @p${at})`,
  ],
  caslAuthz: [
    () => caslAuthz({ ability, subjects: { orders: "Order" } }),
    (q: string, at = 0) => `(${q}[tenantId] = @p${at})`,
  ],
  softDelete: [
    () => softDelete({ tables: ["orders"], column: "deletedAt" }),
    (q: string, _at = 0) => `(${q}[deletedAt] IS NULL)`,
  ],
} as const

describe.each(Object.entries(plugins))("%s", (_name, [plugin, predicate]) => {
  const mssql: AnyDb = sumak({ dialect: mssqlDialect(), schema, plugins: [plugin()] })

  it("filters the table inside a DISTINCT ON derived table, before the rows are numbered", () => {
    const build = (db: AnyDb) =>
      db.selectFrom("orders").select("id").distinctOn("planId").orderBy("planId").toSQL()
    expect(build(mssql).sql).toContain(
      `AS [sumak_rn] FROM [orders] WHERE ${predicate("")}) AS [sumak_d]`,
    )
    for (const dialect of [mysqlDialect(), sqliteDialect()]) {
      const sql = build(sumak({ dialect: dialect as AnyDb, schema, plugins: [plugin()] })).sql
      expect(sql).toMatch(/FROM ["`]orders["`] WHERE \(.+\)\) AS ["`]sumak_d["`] WHERE/)
    }
  })

  it("filters a joined table of a DISTINCT ON query", () => {
    const q = mssql
      .selectFrom("plans")
      .innerJoin("orders", ({ plans, orders }: AnyDb) => orders.planId.eq(plans.id))
      .select("name")
      .distinctOn("planId")
      .orderBy("planId")
      .toSQL()
    expect(q.sql).toContain(
      `ON (([orders].[planId] = [plans].[id]) AND ${predicate("[orders].")})) AS [sumak_d]`,
    )
  })

  it("filters the table a lateral subquery reads", () => {
    const q = mssql
      .selectFrom("plans")
      .leftJoinLateral(({ plans }: AnyDb) =>
        mssql
          .selectFrom("orders")
          .select(({ orders }: AnyDb) => ({ orderId: orders.id }))
          .where(({ orders }: AnyDb) => orders.planId.eq(plans.id))
          .limit(1)
          .as("o"),
      )
      .select("name", "orderId")
      .toSQL()
    expect(q.sql).toBe(
      `SELECT [name], [orderId] FROM [plans] OUTER APPLY (SELECT TOP (@p0) [id] AS [orderId] FROM [orders] WHERE (([planId] = [plans].[id]) AND ${predicate("", 1)})) AS [o]`,
    )
  })

  it("filters a locked table, and refuses a lock on a table it reads through a subquery", () => {
    const lock = { mode: "update", skipLocked: true }
    expect(mssql.selectFrom("orders").select("id").limit(1).lock(lock).toSQL().sql).toBe(
      `SELECT TOP (@p0) [id] FROM [orders] WITH (UPDLOCK, ROWLOCK, READPAST) WHERE ${predicate("", 1)}`,
    )
    const crossed = mssql.selectFrom("plans").crossJoin("orders").select("name").lock(lock)
    expect(() => crossed.toSQL()).toThrow('on "orders", which is not a table of the database')
  })
})
