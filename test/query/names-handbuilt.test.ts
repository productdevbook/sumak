import { describe, expect, it } from "vitest"

import type { SelectNode } from "../../src/ast/nodes.ts"
import { pgNamed } from "./names-fixture.ts"

const select = (column: string, table = "users"): SelectNode => ({
  type: "select",
  distinct: false,
  columns: [{ type: "column_ref", table, column }],
  from: { type: "table_ref", name: "users" },
  joins: [],
  groupBy: [],
  orderBy: [],
  ctes: [],
})

describe("a hand-built node", () => {
  it("is read as keys, like the output of a builder", () => {
    expect(pgNamed.compile(select("userName")).sql).toBe(
      'SELECT "users"."user_name" AS "userName" FROM "users"',
    )
  })

  it("that already holds a database name keeps printing as written", () => {
    expect(pgNamed.compile(select("user_name")).sql).toBe('SELECT "users"."user_name" FROM "users"')
  })

  it("leaves an unknown table and an unknown alias as written", () => {
    const node: SelectNode = {
      ...select("userName", "elsewhere"),
      from: { type: "table_ref", name: "ghosts" },
    }
    expect(pgNamed.compile(node).sql).toBe('SELECT "elsewhere"."userName" FROM "ghosts"')
  })
})
