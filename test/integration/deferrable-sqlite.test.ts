import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectSqlite } from "../../src/introspect/sqlite.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

type Raw = BetterSqlite3Database & { close(): void; exec(sql: string): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

let raw: Raw

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec("PRAGMA foreign_keys = ON")
})

afterEach(() => {
  raw.close()
})

type Tables = Record<string, any>
const connect = (tables: Tables) =>
  sumak({
    dialect: sqliteDialect(),
    driver: betterSqlite3Driver(raw),
    schema: defineSchema({ tables }),
  })
const plan = async (tables: Tables) => {
  const db = connect(tables)
  const live = await readLiveSchema(db, tables)
  const { steps } = planMigration(db, live.before, tables, { allowDestructive: true })
  return { steps: steps.map((s) => s.sql), warnings: live.warnings, removals: live.removals }
}
const push = async (tables: Tables): Promise<void> => {
  const db = connect(tables)
  const live = await readLiveSchema(db, tables)
  await applyMigration(db, live.before, tables, { allowDestructive: true })
}
const clean = { steps: [], warnings: [], removals: [] }

const id = integer().primaryKey()
const parent = () => integer().references("nodes", "id")
const nodes = (column: unknown): Tables => ({ nodes: { id, parent: column } })

describe("a deferrable foreign key on SQLite", () => {
  it("is checked at commit when it is initially deferred", async () => {
    const tables = nodes(parent().deferrable({ initiallyDeferred: true }))
    await push(tables)
    raw.exec("BEGIN; INSERT INTO nodes VALUES (1, 2); INSERT INTO nodes VALUES (2, 1); COMMIT")
    raw.exec("BEGIN; INSERT INTO nodes VALUES (3, 9)")
    expect(() => raw.exec("COMMIT")).toThrow(/FOREIGN KEY/)
    raw.exec("ROLLBACK")
    expect(await plan(tables)).toEqual(clean)
  })

  it("is still checked after each statement without initiallyDeferred", async () => {
    await push(nodes(parent().deferrable()))
    raw.exec("BEGIN")
    expect(() => raw.exec("INSERT INTO nodes VALUES (1, 2)")).toThrow(/FOREIGN KEY/)
    raw.exec("ROLLBACK")
  })

  it("stays as it is with a warning when the schema does not mention it", async () => {
    raw.exec(
      "CREATE TABLE nodes (id integer PRIMARY KEY NOT NULL, parent integer REFERENCES nodes (id) DEFERRABLE INITIALLY DEFERRED)",
    )
    expect(await plan(nodes(parent()))).toEqual({
      steps: [],
      warnings: [
        'foreign key (parent) on "nodes" is DEFERRABLE INITIALLY DEFERRED, which the schema does not say; it stays so. Declare deferrable to keep it in the schema, or deferrable: false to change it',
      ],
      removals: [],
    })
  })

  it("changes by a rebuild that keeps the rows", async () => {
    await push(nodes(parent()))
    raw.exec("INSERT INTO nodes VALUES (1, NULL), (2, 1)")
    const deferred = nodes(parent().deferrable({ initiallyDeferred: true }))
    expect((await plan(deferred)).steps[0]).toBe(
      'CREATE TABLE "__sumak_new_nodes" ("id" integer PRIMARY KEY NOT NULL, "parent" integer REFERENCES "nodes"("id") DEFERRABLE INITIALLY DEFERRED)',
    )
    await push(deferred)
    expect(await plan(deferred)).toEqual(clean)
    const never = nodes(parent().deferrable(false))
    await push(never)
    expect(await plan(never)).toEqual(clean)
    expect(raw.prepare("SELECT id, parent FROM nodes ORDER BY id").all()).toEqual([
      { id: 1, parent: null },
      { id: 2, parent: 1 },
    ])
  })

  it("is taken off by a plan between two schemas", async () => {
    const before = nodes(parent().deferrable({ initiallyDeferred: true }))
    await push(before)
    const after = nodes(parent())
    await applyMigration(connect(after), before, after, { allowDestructive: true })
    expect(await plan(after)).toEqual(clean)
    raw.exec("BEGIN")
    expect(() => raw.exec("INSERT INTO nodes VALUES (1, 2)")).toThrow(/FOREIGN KEY/)
    raw.exec("ROLLBACK")
  })

  it("is not lost by a plan that does not know it", async () => {
    raw.exec(
      "CREATE TABLE nodes (id integer PRIMARY KEY NOT NULL, parent integer REFERENCES nodes (id) DEFERRABLE)",
    )
    const before = nodes(parent())
    const after = nodes(parent().unique())
    await expect(
      applyMigration(connect(after), before, after, { allowDestructive: true }),
    ).rejects.toThrow('the foreign key ("parent") of "nodes" would lose DEFERRABLE')
  })

  it("is read by introspection, on the column and at table level", async () => {
    await push({
      nodes: defineTable(
        "nodes",
        { id, parent: parent().deferrable({ initiallyDeferred: true }), a: integer() },
        {
          constraints: {
            foreignKeys: [
              {
                name: "nodes_up",
                columns: ["a"],
                references: { table: "nodes", columns: ["id"] },
                deferrable: true,
              },
            ],
          },
        },
      ),
    })
    const code = generateSchemaCode(await introspectSqlite(betterSqlite3Driver(raw)))
    expect(code).toContain('.references("nodes", "id").deferrable({ initiallyDeferred: true })')
    expect(code).toMatch(/name: "nodes_up",[\s\S]*deferrable: true,/)
  })
})
