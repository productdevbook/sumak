import { describe, expect, it } from "vitest"

import type { AlterTableNode, CreateTableNode, DropTableNode } from "../../src/ast/ddl-nodes.ts"
import { compileDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { DestructiveMigrationError, diffSchemas } from "../../src/migrate/diff.ts"
import { sql } from "../../src/query/sql.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { boolean, integer, serial, text } from "../../src/schema/index.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

// Running the DDL through db.compileDDL is the easiest way to confirm
// the generated nodes print to valid SQL — no in-memory driver needed.
function compile(nodes: { type: string }[]): string[] {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
  return nodes.map(
    (n) => (compileDDL(db, n as Parameters<typeof compileDDL>[1]) as { sql: string }).sql,
  )
}

describe("diffSchemas", () => {
  describe("greenfield (empty before)", () => {
    it("emits CREATE TABLE for each added table", () => {
      const after = {
        users: { id: serial().primaryKey(), name: text().notNull() },
        posts: {
          id: serial().primaryKey(),
          title: text().notNull(),
          userId: integer().references("users", "id"),
        },
      }
      const nodes = diffSchemas({}, after)
      expect(nodes.every((n) => n.type === "create_table")).toBe(true)
      expect(nodes).toHaveLength(2)
      // Topo order: users before posts (posts.userId references users).
      const names = nodes.map((n) => (n as CreateTableNode).table.name)
      expect(names.indexOf("users")).toBeLessThan(names.indexOf("posts"))
    })

    it("produces compilable SQL", () => {
      const after = { users: { id: serial().primaryKey(), name: text().notNull() } }
      const sqls = compile(diffSchemas({}, after))
      expect(sqls[0]).toContain("CREATE TABLE")
      expect(sqls[0]).toContain(`"users"`)
      expect(sqls[0]).toContain(`"name"`)
    })
  })

  describe("additive changes", () => {
    it("ALTER TABLE ... ADD COLUMN for new columns", () => {
      const before = { users: { id: serial().primaryKey(), name: text().notNull() } }
      const after = {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
          age: integer(),
        },
      }
      const nodes = diffSchemas(before, after)
      expect(nodes).toHaveLength(1)
      expect(nodes[0]!.type).toBe("alter_table")
      const alter = nodes[0] as AlterTableNode
      expect(alter.actions).toHaveLength(1)
      expect(alter.actions[0]!.kind).toBe("add_column")
    })

    it("type / NOT-NULL changes produce alter_column actions", () => {
      const before = { users: { name: text() } }
      const after = { users: { name: text().notNull() } }
      const nodes = diffSchemas(before, after)
      const alter = nodes[0] as AlterTableNode
      const kinds = alter.actions.map((a) => (a.kind === "alter_column" ? a.set.type : a.kind))
      expect(kinds).toContain("set_not_null")
    })
  })

  describe("alter_column carries the full target definition", () => {
    it("every alter_column action holds the after-column definition", () => {
      const nodes = diffSchemas(
        { users: { age: integer().defaultTo(1) } },
        { users: { age: text().notNull().defaultTo("x") } },
      )
      const alter = nodes[0] as AlterTableNode
      const actions = alter.actions.filter((a) => a.kind === "alter_column")
      expect(actions.map((a) => a.set.type)).toEqual([
        "set_data_type",
        "set_not_null",
        "set_default",
      ])
      for (const a of actions) {
        expect(a.definition).toEqual({
          type: "column_definition",
          name: "age",
          dataType: "text",
          notNull: true,
          defaultTo: { type: "literal", value: "x" },
        })
      }
    })

    it("drop_default carries a definition without a default", () => {
      const nodes = diffSchemas(
        { users: { active: boolean().defaultTo(true) } },
        { users: { active: boolean() } },
      )
      const a = (nodes[0] as AlterTableNode).actions[0]!
      expect(a).toMatchObject({
        kind: "alter_column",
        set: { type: "drop_default" },
        definition: { type: "column_definition", name: "active" },
      })
      expect((a as { definition: { defaultTo?: unknown } }).definition.defaultTo).toBeUndefined()
    })
  })

  describe("column defaults", () => {
    function alterSets(nodes: unknown[]) {
      const alter = nodes[0] as AlterTableNode
      return alter.actions.flatMap((a) => (a.kind === "alter_column" ? [a.set] : []))
    }

    it("emits set_default when a column gains a literal default", () => {
      const nodes = diffSchemas(
        { users: { active: boolean() } },
        { users: { active: boolean().defaultTo(true) } },
      )
      expect(alterSets(nodes)).toEqual([
        { type: "set_default", value: { type: "literal", value: true } },
      ])
      expect(compile(nodes)[0]).toContain('ALTER COLUMN "active" SET DEFAULT')
    })

    it("emits set_default when a column gains an expression default", () => {
      const nodes = diffSchemas(
        { users: { createdAt: text() } },
        { users: { createdAt: text().defaultTo(sql`now()`) } },
      )
      const sets = alterSets(nodes)
      expect(sets).toHaveLength(1)
      expect(sets[0]!.type).toBe("set_default")
      expect(compile(nodes)[0]).toContain("SET DEFAULT now()")
    })

    it("emits set_default when the default value changes", () => {
      const nodes = diffSchemas(
        { users: { role: text().defaultTo("member") } },
        { users: { role: text().defaultTo("admin") } },
      )
      expect(alterSets(nodes)).toEqual([
        { type: "set_default", value: { type: "literal", value: "admin" } },
      ])
    })

    it("emits nothing when the default is unchanged", () => {
      const mk = () => ({
        users: { role: text().defaultTo("member"), at: text().defaultTo(sql`now()`) },
      })
      expect(diffSchemas(mk(), mk())).toEqual([])
    })

    it("still emits drop_default when the default is removed", () => {
      const nodes = diffSchemas(
        { users: { role: text().defaultTo("member") } },
        { users: { role: text() } },
      )
      expect(alterSets(nodes)).toEqual([{ type: "drop_default" }])
    })
  })

  describe("unnamed constraint drop", () => {
    it("throws naming the table and the constraint body", () => {
      const before = {
        members: defineTable(
          "members",
          { orgId: integer().notNull(), userId: integer().notNull() },
          { constraints: { uniques: [{ columns: ["orgId", "userId"] }] } },
        ),
      }
      const after = {
        members: defineTable("members", {
          orgId: integer().notNull(),
          userId: integer().notNull(),
        }),
      }
      expect(() => diffSchemas(before, after, { allowDestructive: true })).toThrow(
        /unnamed constraint on table "members" \(unique:orgId,userId\).*name/,
      )
    })

    it('is skipped like every other drop under allowDestructive: "ignore"', () => {
      const before = {
        members: defineTable(
          "members",
          { orgId: integer().notNull(), userId: integer().notNull() },
          { constraints: { uniques: [{ columns: ["orgId", "userId"] }] } },
        ),
      }
      const after = {
        members: defineTable("members", {
          orgId: integer().notNull(),
          userId: integer().notNull(),
        }),
      }
      expect(diffSchemas(before, after, { allowDestructive: "ignore" })).toEqual([])
    })
  })

  describe("destructive changes", () => {
    it("throws DestructiveMigrationError on DROP TABLE without opt-in", () => {
      const before = { old_table: { id: serial().primaryKey() } }
      const after = {}
      expect(() => diffSchemas(before, after)).toThrow(DestructiveMigrationError)
    })

    it("throws DestructiveMigrationError on DROP COLUMN without opt-in", () => {
      const before = { users: { id: serial().primaryKey(), gone: text() } }
      const after = { users: { id: serial().primaryKey() } }
      expect(() => diffSchemas(before, after)).toThrow(DestructiveMigrationError)
    })

    it("allowDestructive: true emits DROP TABLE", () => {
      const before = { old_table: { id: serial().primaryKey() } }
      const after = {}
      const nodes = diffSchemas(before, after, { allowDestructive: true })
      expect(nodes).toHaveLength(1)
      expect(nodes[0]!.type).toBe("drop_table")
      expect((nodes[0] as DropTableNode).table.name).toBe("old_table")
    })

    it("allowDestructive: 'ignore' skips drops but applies additive changes", () => {
      const before = { old_table: { id: serial().primaryKey() } }
      // Drop the old table while adding a new one — exercises the destructive path.
      const after2 = { new_table: { id: serial().primaryKey() } }
      const nodes = diffSchemas(before, after2, { allowDestructive: "ignore" })
      expect(nodes.every((n) => n.type !== "drop_table")).toBe(true)
      // The CREATE for new_table still fires.
      expect(nodes.some((n) => n.type === "create_table")).toBe(true)
    })
  })

  describe("ordering", () => {
    it("drops happen before creates / adds", () => {
      const before = {
        old_table: { id: serial().primaryKey() },
        users: { id: serial().primaryKey() },
      }
      const after = {
        users: { id: serial().primaryKey(), name: text().notNull() },
        posts: { id: serial().primaryKey() },
      }
      const nodes = diffSchemas(before, after, { allowDestructive: true })
      const kinds = nodes.map((n) => n.type)
      const dropIdx = kinds.indexOf("drop_table")
      const createIdx = kinds.indexOf("create_table")
      const alterIdx = kinds.indexOf("alter_table")
      expect(dropIdx).toBeLessThan(createIdx)
      expect(createIdx).toBeLessThan(alterIdx)
    })
  })

  describe("no-op", () => {
    it("identical schemas produce an empty diff", () => {
      const schema = { users: { id: serial().primaryKey(), name: text().notNull() } }
      expect(diffSchemas(schema, schema)).toEqual([])
    })
  })
})
