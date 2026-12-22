import { describe, expect, it } from "vitest"

import type { DDLNode } from "../../src/ast/ddl-nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { markLive } from "../../src/migrate/constraints.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration, runPlan, withMigrationLock } from "../../src/migrate/runner.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import type { CheckDef, IndexDef } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const withCheck = (c: CheckDef) => ({
  lm_t: defineTable("lm_t", { id: integer() }, { constraints: { checks: [c] } }),
})
const withIndex = (i: IndexDef) => ({
  lm_t: defineTable("lm_t", { id: integer() }, { indexes: [i] }),
})
const kinds = (nodes: DDLNode[]): string[] => nodes.map((n) => n.type)

describe("markLive", () => {
  it("leaves an identical same-named constraint alone when neither side is marked", () => {
    const c = { name: "lm_ck", expression: "id > 0" }
    expect(diffSchemas(withCheck(c), withCheck({ ...c }), { allowDestructive: true })).toEqual([])
  })

  it("re-creates a same-named constraint whose body differs when neither side is marked", () => {
    const c = { name: "lm_ck", expression: "id > 0" }
    const nodes = diffSchemas(withCheck(c), withCheck({ ...c, expression: "id > 1" }), {
      allowDestructive: true,
    })
    expect(
      nodes.flatMap((n) => (n.type === "alter_table" ? n.actions.map((a) => a.kind) : [])),
    ).toEqual(["drop_constraint", "add_constraint"])
  })

  it("makes a marked constraint differ from the same-named one in the schema", () => {
    const live = markLive({ name: "lm_ck", expression: "id > 0" })
    const nodes = diffSchemas(withCheck(live), withCheck({ name: "lm_ck", expression: "id > 0" }), {
      allowDestructive: true,
    })
    const actions = nodes.flatMap((n) =>
      n.type === "alter_table" ? n.actions.map((a) => a.kind) : [],
    )
    expect(actions).toEqual(["drop_constraint", "add_constraint"])
  })

  it("makes a marked index differ from the same-named one in the schema", () => {
    const live = markLive({ name: "lm_idx", columns: ["id"] })
    const nodes = diffSchemas(withIndex(live), withIndex({ name: "lm_idx", columns: ["id"] }), {
      allowDestructive: true,
    })
    expect(kinds(nodes)).toEqual(["drop_index", "create_index"])
  })
})

describe("runPlan searchPath", () => {
  const recorder = (): { driver: Driver; sql: string[] } => {
    const sql: string[] = []
    return {
      sql,
      driver: mockDriver("pg", {
        connection: "single",
        async query(s) {
          sql.push(s)
          return []
        },
        async execute(s) {
          sql.push(s)
          return { affected: 0 }
        },
      }),
    }
  }

  it("sets the search_path inside the transaction before the first step and does not count it", async () => {
    const { driver, sql } = recorder()
    const db = sumak({
      dialect: pgDialect(),
      driver,
      schema: defineSchema({ tables: { lm_t: { id: integer() } } }),
    })
    const plan = planMigration(db, {}, { lm_t: { id: integer() } })
    const result = await runPlan(db, plan, { lock: false, searchPath: "app" })
    expect(result.applied).toBe(1)
    expect(sql).toEqual([
      "BEGIN",
      'SET LOCAL search_path TO "app"',
      expect.stringContaining("CREATE TABLE"),
      "COMMIT",
    ])
  })

  it("leaves the search_path alone for public or when none is given", async () => {
    for (const searchPath of [undefined, "public"]) {
      const { driver, sql } = recorder()
      const db = sumak({
        dialect: pgDialect(),
        driver,
        schema: defineSchema({ tables: { lm_t: { id: integer() } } }),
      })
      await runPlan(db, planMigration(db, {}, { lm_t: { id: integer() } }), {
        lock: false,
        searchPath,
      })
      expect(sql.some((s) => s.includes("search_path"))).toBe(false)
    }
  })
})

describe("withMigrationLock", () => {
  it("holds the lock around the callback and releases it afterwards", async () => {
    const sql: string[] = []
    const driver: Driver = mockDriver("pg", {
      connection: "single",
      async query(s) {
        sql.push(s)
        return [{ locked: true }]
      },
      async execute(s) {
        sql.push(s)
        return { affected: 0 }
      },
    })
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    await withMigrationLock(db, async () => {
      sql.push("work")
    })
    expect(sql.map((s) => s.split("(")[0])).toEqual([
      "SELECT pg_try_advisory_lock",
      "work",
      "SELECT pg_advisory_unlock",
    ])
  })
})
