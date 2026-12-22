import { describe, expect, it } from "vitest"

import { col, eq } from "../../src/ast/expression.ts"
import type { JoinNode, OrderByNode, SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { selectNode } from "../helpers/nodes.ts"

describe("mysqlDialect", () => {
  it("creates a dialect with name mysql", () => {
    const dialect = mysqlDialect()
    expect(dialect.name).toBe("mysql")
  })

  it("creates a MysqlPrinter", () => {
    const dialect = mysqlDialect()
    const printer = dialect.createPrinter()
    const result = printer.print(selectNode("users", "id"))
    expect(result.sql).toContain("`id`")
  })
})

describe("MySQL unsupported-feature guards", () => {
  it("DELETE ... RETURNING throws UnsupportedDialectFeatureError", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    expect(() =>
      // @ts-expect-error RETURNING is not available on mysql
      db
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .returning("id")
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("FULL JOIN throws UnsupportedDialectFeatureError", () => {
    const printer = new MysqlPrinter()
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("a"),
      columns: [{ type: "star" }],
      joins: [
        {
          type: "join",
          joinType: "FULL",
          table: tableRef("b"),
          on: eq(col("a_id"), col("b_id")),
        } satisfies JoinNode,
      ],
    }
    expect(() => printer.print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("NULLS LAST in ORDER BY becomes a key in front", () => {
    const printer = new MysqlPrinter()
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("t"),
      columns: [{ type: "star" }],
      orderBy: [{ expr: col("name"), direction: "ASC", nulls: "LAST" } satisfies OrderByNode],
    }
    expect(printer.print(node).sql).toBe("SELECT * FROM `t` ORDER BY `name` IS NULL, `name` ASC")
  })
})
