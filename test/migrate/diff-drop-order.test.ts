import { describe, expect, it } from "vitest"

import type { AlterTableNode, DDLNode } from "../../src/ast/ddl-nodes.ts"
import { compileDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

function compile(nodes: DDLNode[]): string[] {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
  return nodes.map((n) => (compileDDL(db, n) as { sql: string }).sql)
}

describe("diffSchemas — destructive step order", () => {
  it("drops the referencing table before the table it references", () => {
    const before = {
      authors: { id: serial().primaryKey() },
      posts: { id: serial().primaryKey(), authorId: integer().references("authors", "id") },
    }
    const sqls = compile(diffSchemas(before, {}, { allowDestructive: true }))
    expect(sqls).toEqual(['DROP TABLE IF EXISTS "posts"', 'DROP TABLE IF EXISTS "authors"'])
  })

  it("orders a three-table chain from the leaf up, whatever the declaration order", () => {
    const before = {
      a: { id: serial().primaryKey() },
      b: { id: serial().primaryKey(), aId: integer().references("a", "id") },
      c: { id: serial().primaryKey(), bId: integer().references("b", "id") },
    }
    const tables = diffSchemas(before, {}, { allowDestructive: true }).map(
      (n) => (n as { table: { name: string } }).table.name,
    )
    expect(tables).toEqual(["c", "b", "a"])
  })

  it("drops a surviving table's foreign key before the table it pointed at", () => {
    const before = {
      authors: { id: serial().primaryKey() },
      posts: { id: serial().primaryKey(), authorId: integer().references("authors", "id") },
    }
    const after = { posts: { id: serial().primaryKey(), authorId: integer() } }
    const sqls = compile(diffSchemas(before, after, { allowDestructive: true }))
    expect(sqls).toHaveLength(2)
    expect(sqls[0]).toMatch(/^ALTER TABLE "posts" DROP CONSTRAINT /)
    expect(sqls[1]).toBe('DROP TABLE IF EXISTS "authors"')
  })

  it("drops constraints and indexes, then columns, then tables", () => {
    const before = {
      gone: defineTable(
        "gone",
        { id: serial().primaryKey() },
        {
          indexes: [{ name: "gone_id_idx", columns: ["id"] }],
        },
      ),
      keep: defineTable(
        "keep",
        { id: serial().primaryKey(), a: integer(), b: integer(), c: integer() },
        {
          constraints: { checks: [{ name: "keep_a_pos", expression: "a > 0" }] },
          indexes: [{ name: "keep_b_idx", columns: ["b"] }],
        },
      ),
    }
    const after = { keep: { id: serial().primaryKey(), a: integer(), b: integer() } }
    const nodes = diffSchemas(before, after, { allowDestructive: true })
    const rank = (n: DDLNode): number => {
      if (n.type === "drop_index") return 0
      if (n.type === "drop_table") return 2
      const actions = (n as AlterTableNode).actions
      return actions.some((a) => a.kind === "drop_column") ? 1 : 0
    }
    const ranks = nodes.map(rank)
    expect(ranks).toEqual([...ranks].sort())
    expect(nodes.map((n) => n.type)).toContain("drop_table")
    expect(ranks.at(-1)).toBe(2)
    expect(ranks).toContain(1)
  })

  it("splits a table's key drops and column drops into separate statements", () => {
    const before = {
      t: defineTable(
        "t",
        { id: serial().primaryKey(), a: integer() },
        { constraints: { checks: [{ name: "t_id_pos", expression: "id > 0" }] } },
      ),
    }
    const after = { t: { id: serial().primaryKey() } }
    const sqls = compile(diffSchemas(before, after, { allowDestructive: true }))
    expect(sqls).toEqual([
      'ALTER TABLE "t" DROP CONSTRAINT "t_id_pos"',
      'ALTER TABLE "t" DROP COLUMN "a"',
    ])
  })

  it("puts every table's key drops ahead of every table's column drops", () => {
    const before = {
      p: { id: serial().primaryKey(), extra: text() },
      c: { id: serial().primaryKey(), pId: integer().references("p", "id") },
    }
    const after = {
      p: { id: serial().primaryKey() },
      c: { id: serial().primaryKey(), pId: integer() },
    }
    const sqls = compile(diffSchemas(before, after, { allowDestructive: true }))
    expect(sqls[0]).toMatch(/DROP CONSTRAINT/)
    expect(sqls[1]).toBe('ALTER TABLE "p" DROP COLUMN "extra"')
  })
})
