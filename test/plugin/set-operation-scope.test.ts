import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { col, param } from "../../src/ast/expression.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import type { InsertNode, SelectNode } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { RowScopeError } from "../../src/errors.ts"
import { caslAuthz } from "../../src/plugin/casl.ts"
import { multiTenant, softDelete } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, serial, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { createInsertNode } from "../helpers/nodes.ts"

const table = () => ({
  id: serial().primaryKey(),
  tenant_id: integer().defaultTo(0),
  deleted_at: timestamp(),
})
const schema = defineSchema({ tables: { a: table(), b: table(), c: table(), log: table() } })
const listed = ["a", "b", "c"]

const rules = new AbilityBuilder(createMongoAbility)
for (const subject of ["A", "B", "C"]) rules.can("read", subject, { tenant_id: 7 })

const plugins: Record<string, () => SumakPlugin> = {
  multiTenant: () => multiTenant({ tables: listed, tenantId: 7 }),
  caslAuthz: () => caslAuthz({ ability: rules.build(), subjects: { a: "A", b: "B", c: "C" } }),
  softDelete: () => softDelete({ tables: listed }),
}

const make = (dialect: Dialect<SQLDialect>, plugin: SumakPlugin) =>
  sumak({ dialect, schema, plugins: [plugin] })

const compound = (db: ReturnType<typeof make>) =>
  db
    .selectFrom("a")
    .select("id")
    .union(db.selectFrom("b").select("id"))
    .intersect(db.selectFrom("c").select("id"))

describe("every operand of a.union(b).intersect(c) is filtered", () => {
  const dialects: Record<string, () => Dialect<SQLDialect>> = {
    pg: () => pgDialect(),
    mysql: () => mysqlDialect(),
    sqlite: sqliteDialect,
    mssql: mssqlDialect,
  }
  for (const [name, plugin] of Object.entries(plugins)) {
    it.each(Object.keys(dialects))(`${name} on %s`, (d) => {
      const { sql, params } = compound(make(dialects[d]!(), plugin())).toSQL()
      const filter =
        name === "softDelete" ? ".deleted_at. IS NULL" : ".tenant_id. = (?:\\$\\d|\\?|@p\\d)"
      for (const operand of listed) {
        expect(sql).toMatch(new RegExp(`FROM .${operand}. WHERE \\(${filter}\\)`))
      }
      expect(params).toEqual(name === "softDelete" ? [] : [7, 7, 7])
    })
  }

  it("INSERT ... SELECT without the tenant column filters every operand and adds it once", () => {
    const db = make(pgDialect(), multiTenant({ tables: [...listed, "log"], tenantId: 7 }))
    const { sql, params } = db.insertInto("log").fromSelect(["id"], compound(db)).toSQL()
    expect(sql).toBe(
      'INSERT INTO "log" ("id", "tenant_id") SELECT "src".*, $1 FROM ((SELECT "id" FROM "a" WHERE ("tenant_id" = $2) UNION SELECT "id" FROM "b" WHERE ("tenant_id" = $3)) INTERSECT SELECT "id" FROM "c" WHERE ("tenant_id" = $4)) AS "src"',
    )
    expect(params).toEqual([7, 7, 7, 7])
  })

  it("INSERT ... SELECT checks the tenant id every operand writes", () => {
    const db = make(pgDialect(), multiTenant({ tables: ["log"], tenantId: 7 }))
    const operand = (name: string, tenant: number): SelectNode => ({
      ...createSelectNode(),
      columns: [col("id"), param(0, tenant)],
      from: { type: "table_ref", name },
    })
    const insert = (middle: number): InsertNode => ({
      ...createInsertNode({ type: "table_ref", name: "log" }),
      columns: ["id", "tenant_id"],
      source: {
        ...operand("a", 7),
        setOp: {
          op: "INTERSECT",
          query: operand("c", 7),
          left: { op: "UNION", query: operand("b", middle) },
        },
      },
    })
    expect(db.compile(insert(7)).params).toEqual([7, 7, 7])
    expect(() => db.compile(insert(8))).toThrow(RowScopeError)
  })
})
