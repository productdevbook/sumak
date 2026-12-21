import { describe, expect, it } from "vitest"

import { col, eq, param, star } from "../../src/ast/expression.ts"
import { createInsertNode } from "../../src/ast/nodes.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { insertNode, selectNode, updateNode } from "../helpers/nodes.ts"

describe("MysqlPrinter", () => {
  const printer = new MysqlPrinter()

  it("prints INSERT ... DEFAULT VALUES as an empty row", () => {
    const node = { ...createInsertNode({ type: "table_ref", name: "users" }), defaultValues: true }
    expect(printer.print(node).sql).toBe("INSERT INTO `users` () VALUES ()")
  })

  it("uses ? parameter style", () => {
    const node = { ...selectNode("users", "id"), where: eq(col("id"), param(0, 42)) }
    const result = printer.print(node)
    expect(result.sql).toContain("?")
    expect(result.sql).not.toContain("$")
    expect(result.params).toEqual([42])
  })

  it("uses backtick identifiers", () => {
    const node = selectNode("users", "name")
    const result = printer.print(node)
    expect(result.sql).toContain("`name`")
    expect(result.sql).toContain("`users`")
  })

  it("escapes backticks in identifiers", () => {
    const node = selectNode("users", "col`name")
    const result = printer.print(node)
    expect(result.sql).toContain("`col``name`")
  })

  it("throws on RETURNING in INSERT", () => {
    const node = { ...insertNode("users", ["name"], "Alice"), returning: [star()] }
    expect(() => printer.print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("handles FOR UPDATE", () => {
    const node = { ...selectNode("users", "id"), lock: { mode: "UPDATE" as const } }
    const result = printer.print(node)
    expect(result.sql).toContain("FOR UPDATE")
  })

  it("UPDATE ... JOIN (multi-table) puts JOIN right after the target — no FROM", () => {
    const node = {
      ...updateNode("users"),
      joins: [
        {
          type: "join" as const,
          joinType: "INNER" as const,
          table: { type: "table_ref" as const, name: "orders" },
          on: eq(col("id"), col("user_id")),
        },
      ],
      set: [{ column: "name", value: param(0, "Bob") }],
      where: eq(col("id"), param(1, 1)),
    }
    const r = printer.print(node)
    expect(r.sql).toContain("UPDATE")
    expect(r.sql).toContain("INNER JOIN")
    expect(r.sql).toContain("SET")
    expect(r.sql).not.toContain("FROM")
    const joinIdx = r.sql.indexOf("INNER JOIN")
    const setIdx = r.sql.indexOf("SET")
    expect(joinIdx).toBeLessThan(setIdx)
  })

  it("UPDATE ... JOIN qualifies SET columns with the target's alias", () => {
    const node = {
      ...updateNode("users"),
      table: { type: "table_ref" as const, name: "users", alias: "u" },
      joins: [
        {
          type: "join" as const,
          joinType: "INNER" as const,
          table: { type: "table_ref" as const, name: "orders" },
          on: eq(col("id"), col("user_id")),
        },
      ],
      set: [{ column: "name", value: param(0, "Bob") }],
    }
    expect(printer.print(node).sql).toContain("SET `u`.`name` = ?")
  })

  it("UPDATE ... FROM is a CROSS JOIN on MySQL", () => {
    const node = {
      ...updateNode("users"),
      from: { type: "table_ref" as const, name: "orders" },
      set: [{ column: "name", value: param(0, "Bob") }],
    }
    expect(printer.print(node).sql).toBe(
      "UPDATE `users` CROSS JOIN `orders` SET `users`.`name` = ?",
    )
  })
})
