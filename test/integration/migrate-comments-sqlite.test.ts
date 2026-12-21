import { describe, expect, it } from "vitest"

import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void; prepare(sql: string): { all(): unknown[] } }

describe("comments on sqlite", () => {
  it("applies a schema with table and column comments", async () => {
    const sqlite = new Database(":memory:")
    try {
      const after = {
        t: defineTable(
          "t",
          { id: serial().primaryKey(), a: text().comment("one") },
          { comment: "tbl" },
        ),
      }
      const db = sumak({
        dialect: liveSqliteDialect(),
        driver: betterSqlite3Driver(sqlite),
        schema: defineSchema({ tables: {} }),
      })
      const result = await applyMigration(db, {}, after)
      expect(result.applied).toBe(1)
      const changed = {
        t: defineTable(
          "t",
          { id: serial().primaryKey(), a: text().comment("two") },
          { comment: "tbl2" },
        ),
      }
      expect((await applyMigration(db, after, changed)).applied).toBe(0)
      expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 't'").all()).toHaveLength(
        1,
      )
    } finally {
      sqlite.close()
    }
  })
})
