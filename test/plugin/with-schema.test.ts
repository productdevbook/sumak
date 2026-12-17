import { describe, expect, it } from "vitest"

import { col, eq, param } from "../../src/ast/expression.ts"
import type { ASTNode } from "../../src/ast/nodes.ts"
import { WithSchemaPlugin } from "../../src/plugin/with-schema.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { deleteNode, insertNode, selectNode, updateNode } from "../helpers/nodes.ts"

const pg = new PgPrinter()
const plugin = new WithSchemaPlugin("public")

function compile(node: ASTNode): string {
  const transformed = plugin.transformTree(node)
  return pg.print(transformed).sql
}

describe("WithSchemaPlugin", () => {
  it("adds schema to SELECT FROM", () => {
    const node = selectNode("users", "id")
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
  })

  it("adds schema to JOIN tables", () => {
    const node = {
      ...selectNode("users"),
      joins: [
        {
          type: "join" as const,
          joinType: "INNER" as const,
          table: { type: "table_ref" as const, name: "posts" },
          on: eq(col("users.id"), col("posts.user_id")),
        },
      ],
    }
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
    expect(sql).toContain('"public"."posts"')
  })

  it("adds schema to INSERT INTO", () => {
    const node = insertNode("users", ["name"], "Alice")
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
  })

  it("adds schema to UPDATE", () => {
    const node = { ...updateNode("users"), set: [{ column: "name", value: param(0, "Bob") }] }
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
  })

  it("adds schema to DELETE FROM", () => {
    const node = deleteNode("users")
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
  })

  it("does not override existing schema", () => {
    const node = {
      ...selectNode("users"),
      from: { type: "table_ref" as const, name: "users", schema: "custom" },
    }
    const sql = compile(node)
    expect(sql).toContain('"custom"."users"')
    expect(sql).not.toContain('"public"')
  })
})
