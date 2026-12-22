import { describe, expect, it } from "vitest"

import type { DDLNode } from "../../src/ast/ddl-nodes.ts"
import { compileDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { DestructiveMigrationError, diffSchemas, isDestructive } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { bigint, integer, numeric, serial, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const verdict: Record<DDLNode["type"], boolean> = {
  create_table: false,
  alter_table: false,
  drop_table: true,
  create_index: false,
  drop_index: true,
  create_view: false,
  drop_view: false,
  refresh_materialized_view: false,
  truncate_table: true,
  create_schema: false,
  drop_schema: true,
  comment_on: false,
  backfill_column: false,
  reset_identity: false,
  create_sequence: false,
  drop_sequence: true,
  alter_sequence: false,
  vacuum: false,
  analyze: false,
  reindex: false,
  create_policy: false,
  drop_policy: false,
  alter_policy: false,
  create_extension: false,
  drop_extension: false,
  create_type_enum: false,
  drop_type: true,
  create_domain: false,
  drop_domain: false,
  alter_type_add_value: false,
  alter_type_rename: false,
  alter_type_rename_value: false,
  lock_table: false,
  copy: false,
  listen: false,
  unlisten: false,
  notify: false,
  create_function: false,
  drop_function: false,
  create_trigger: false,
  drop_trigger: false,
  create_role: false,
  alter_role: false,
  drop_role: true,
  grant: false,
  revoke: false,
  rebuild_copy: false,
  rebuild_sequence: false,
  rebuild_object: false,
  create_virtual_table: false,
  fill_virtual_table: false,
}

const table = { type: "table_ref", name: "t" }

describe("isDestructive", () => {
  it.each(Object.entries(verdict))("%s -> %s", (type, expected) => {
    expect(isDestructive({ type, actions: [] } as unknown as DDLNode)).toBe(expected)
  })

  const alter = (action: object): DDLNode =>
    ({ type: "alter_table", table, actions: [action] }) as unknown as DDLNode

  it.each([
    [{ kind: "drop_column", column: "a" }, true],
    [{ kind: "drop_constraint", name: "c" }, true],
    [{ kind: "rename_column", from: "a", to: "b" }, false],
    [{ kind: "rename_table", to: "u" }, false],
    [
      { kind: "add_column", column: { type: "column_definition", name: "a", dataType: "text" } },
      false,
    ],
    [{ kind: "alter_column", column: "a", set: { type: "set_not_null" } }, false],
    [
      { kind: "alter_column", column: "a", set: { type: "set_data_type", dataType: "text" } },
      false,
    ],
    [
      {
        kind: "alter_column",
        column: "a",
        set: { type: "set_data_type", dataType: "int", narrowing: true },
      },
      true,
    ],
    [{ kind: "set_rls", mode: "enable" }, false],
    [{ kind: "alter_column", column: "a", set: { type: "add_identity", identity: {} } }, false],
    [
      { kind: "alter_column", column: "a", set: { type: "set_identity", kind: "byDefault" } },
      false,
    ],
    [{ kind: "alter_column", column: "a", set: { type: "drop_identity" } }, true],
  ])("alter_table action %j -> %s", (action, expected) => {
    expect(isDestructive(alter(action))).toBe(expected)
  })
})

describe("dropping the sequence of a serial that became an identity", () => {
  it("is not destructive", () => {
    expect(isDestructive({ type: "drop_sequence", name: "s", ownedByIdentity: true })).toBe(false)
    expect(isDestructive({ type: "drop_sequence", name: "s" })).toBe(true)
  })
})

describe("the steps of a table rebuild", () => {
  const ref = { type: "table_ref", name: "t" } as const

  it("are destructive only when the copy leaves something out", () => {
    const copy = { type: "rebuild_copy", from: ref, to: ref, rowid: true, columns: [] } as const
    expect(isDestructive({ ...copy, columns: [] })).toBe(false)
    expect(isDestructive({ ...copy, columns: [], destructive: true })).toBe(true)
    expect(isDestructive({ type: "drop_table", table: ref, rebuild: true })).toBe(false)
    expect(isDestructive({ type: "drop_index", name: "i", recreated: true })).toBe(false)
  })
})

describe("filling an FTS5 table that is made again", () => {
  const ref = { type: "table_ref", name: "t" } as const

  it("is destructive only when it leaves the text of a column behind", () => {
    expect(isDestructive({ type: "fill_virtual_table", table: ref, from: ref, left: [] })).toBe(
      false,
    )
    expect(isDestructive({ type: "fill_virtual_table", table: ref, from: ref, left: ["a"] })).toBe(
      true,
    )
  })
})

describe("narrowing a column type", () => {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
  const change = (from: object, to: object) =>
    diffSchemas(
      { t: { id: serial().primaryKey(), c: from as never } },
      {
        t: { id: serial().primaryKey(), c: to as never },
      },
    )

  it.each([
    ["varchar(255) to varchar(50)", varchar(255), varchar(50)],
    ["text to varchar(10)", text(), varchar(10)],
    ["bigint to integer", bigint(), integer()],
    ["numeric(10,2) to numeric(8,2)", numeric(10, 2), numeric(8, 2)],
  ])("%s is gated by allowDestructive", (_name, from, to) => {
    expect(() => change(from, to)).toThrow(DestructiveMigrationError)
  })

  it.each([
    ["varchar(50) to varchar(255)", varchar(50), varchar(255)],
    ["varchar(50) to text", varchar(50), text()],
    ["integer to bigint", integer(), bigint()],
    ["text to integer", text(), integer()],
  ])("%s is not", (_name, from, to) => {
    expect(() => change(from, to)).not.toThrow()
  })

  it("marks the plan destructive and keeps the SQL", () => {
    const before = { t: { id: serial().primaryKey(), c: varchar(255) } }
    const after = { t: { id: serial().primaryKey(), c: varchar(50) } }
    const plan = planMigration(db, before, after, { allowDestructive: true })
    expect(plan.hasDestructiveSteps).toBe(true)
    expect(plan.steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE "t" ALTER COLUMN "c" SET DATA TYPE varchar(50)',
    ])
    const nodes = diffSchemas(before, after, { allowDestructive: true })
    expect((compileDDL(db, nodes[0]!) as { sql: string }).sql).toContain("varchar(50)")
  })

  it("is skipped under ignore", () => {
    const before = { t: { id: serial().primaryKey(), c: varchar(255) } }
    const after = { t: { id: serial().primaryKey(), c: varchar(50) } }
    expect(diffSchemas(before, after, { allowDestructive: "ignore" })).toEqual([])
  })

  it("a plan that only adds is not destructive", () => {
    const plan = planMigration(db, {}, { t: { id: serial().primaryKey() } })
    expect(plan.hasDestructiveSteps).toBe(false)
  })
})
