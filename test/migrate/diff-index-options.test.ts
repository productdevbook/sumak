import { describe, expect, it } from "vitest"

import type { CreateIndexNode, DropIndexNode } from "../../src/ast/ddl-nodes.ts"
import { column, sql } from "../../src/index.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { IndexDef } from "../../src/schema/table.ts"
import { defineTable } from "../../src/schema/table.ts"

const schema = (...indexes: IndexDef[]) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      users: defineTable(
        "users",
        { id: serial().primaryKey(), emailAddr: text(), fullName: text().name("display_name") },
        { indexes },
      ),
    },
  })

const base: IndexDef = { name: "i", columns: ["emailAddr"] }

function replaced(before: IndexDef, after: IndexDef) {
  const steps = diffSchemas(schema(before), schema(after), { allowDestructive: true })
  return {
    types: steps.map((s) => s.type),
    created: steps.find((s) => s.type === "create_index") as CreateIndexNode | undefined,
    dropped: steps.find((s) => s.type === "drop_index") as DropIndexNode | undefined,
  }
}

describe("diffSchemas — index options", () => {
  const changes: [string, IndexDef, IndexDef][] = [
    ["include", { ...base, include: ["fullName"] }, { ...base, include: [] }],
    ["include columns", { ...base, include: ["fullName"] }, { ...base, include: ["emailAddr"] }],
    [
      "opclass",
      { name: "i", columns: [{ column: "emailAddr", opclass: "text_pattern_ops" }] },
      { name: "i", columns: ["emailAddr"] },
    ],
    ["with", { ...base, with: { fillfactor: 70 } }, { ...base, with: { fillfactor: 80 } }],
    ["with removed", { ...base, with: { fillfactor: 70 } }, base],
    ["using", { ...base, using: "hash" }, base],
    [
      "nulls",
      { name: "i", columns: [{ column: "emailAddr", nulls: "first" }] },
      { name: "i", columns: [{ column: "emailAddr", nulls: "last" }] },
    ],
    [
      "collate",
      { name: "i", columns: [{ column: "emailAddr", collate: "C" }] },
      { name: "i", columns: ["emailAddr"] },
    ],
    [
      "prefix",
      { name: "i", columns: [{ column: "emailAddr", prefix: 5 }] },
      { name: "i", columns: [{ column: "emailAddr", prefix: 6 }] },
    ],
    [
      "expression",
      { name: "i", columns: [{ expression: sql`lower(email_addr)` }] },
      { name: "i", columns: [{ expression: sql`upper(email_addr)` }] },
    ],
    [
      "column to expression",
      { name: "i", columns: ["emailAddr"] },
      { name: "i", columns: [{ expression: column("emailAddr") }] },
    ],
  ]

  for (const [label, before, after] of changes) {
    it(`a change of ${label} is DROP INDEX then CREATE INDEX`, () => {
      const { types, created, dropped } = replaced(before, after)
      expect(types).toEqual(["drop_index", "create_index"])
      expect(dropped!.name).toBe("i")
      expect(created!.name).toBe("i")
    })
  }

  it("an equal definition is no step, however direction is spelled", () => {
    const a: IndexDef = {
      name: "i",
      columns: [{ column: "emailAddr", direction: "DESC" }],
      include: ["fullName"],
      with: { fillfactor: 70, fastupdate: false },
    }
    const b: IndexDef = {
      name: "i",
      columns: [{ column: "emailAddr", direction: "desc" }],
      include: ["fullName"],
      with: { fastupdate: false, fillfactor: 70 },
    }
    expect(diffSchemas(schema(a), schema(b))).toEqual([])
  })

  it("the created index holds database names for columns, include and expression keys", () => {
    const { created } = replaced(base, {
      name: "i",
      columns: [{ column: "fullName", nulls: "last" }, { expression: column("emailAddr") }],
      include: ["emailAddr"],
      with: { fillfactor: 70 },
    })
    expect(created!.columns[0]).toEqual({ column: "display_name", nulls: "last" })
    expect(JSON.stringify(created!.columns[1])).toContain('"email_addr"')
    expect(JSON.stringify(created!.columns[1])).not.toContain("emailAddr")
    expect(created!.include).toEqual(["email_addr"])
    expect(created!.with).toEqual({ fillfactor: 70 })
  })
})
