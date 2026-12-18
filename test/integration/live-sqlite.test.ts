import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { migrateCommand } from "../../src/cli/commands/migrate.ts"
import type { SumakConfig } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void }
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"

let db: BetterSqlite3Database & { close(): void }
let stdout: string
let stderr: string

beforeEach(() => {
  db = new Database(":memory:")
  stdout = ""
  stderr = ""
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
    stdout += chunk
    return true
  }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
    stderr += chunk
    return true
  }) as typeof process.stderr.write)
})

afterEach(() => {
  vi.restoreAllMocks()
  db.close()
})

interface Variant {
  score?: number
  unique?: boolean
  extra?: boolean
}

const tables = (v: Variant = {}) => ({
  sl_users: defineTable(
    "sl_users",
    {
      id: integer().primaryKey(),
      name: text().notNull(),
      score: integer()
        .notNull()
        .defaultTo(v.score ?? 0),
      ...(v.extra ? { nick: text() } : {}),
    },
    { indexes: [{ name: "sl_users_name_idx", columns: ["name"], unique: v.unique ?? false }] },
  ),
  sl_orders: defineTable(
    "sl_orders",
    {
      order_no: integer().notNull(),
      line_no: integer().notNull(),
      user_id: integer().notNull().references("sl_users", "id"),
      qty: integer().notNull(),
    },
    {
      constraints: {
        primaryKey: ["order_no", "line_no"],
        checks: [{ expression: "qty > 0" }],
        uniques: [["order_no", "user_id"]],
      },
    },
  ),
})

const config = (schema: SumakConfig["schema"]): SumakConfig => ({
  dialect: "sqlite",
  driver: () => betterSqlite3Driver(db),
  schema,
})

const forVariant = (v: Variant = {}) => config(() => defineSchema({ tables: tables(v) }))

const migrate = async (
  cfg: SumakConfig,
  sub: "up" | "plan",
  flags: Record<string, string | boolean> = {},
): Promise<string> => {
  stdout = ""
  stderr = ""
  await migrateCommand(cfg, { flags, positional: [sub] })
  return stdout
}

const names = (): string[] =>
  (
    db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'") as unknown as {
      all(): { name: string }[]
    }
  )
    .all()
    .map((r) => r.name)

describe("sumak migrate against a live SQLite database", () => {
  it("creates the tables, then reports no changes and leaves no scratch table behind", async () => {
    await migrate(forVariant(), "up")
    expect(stderr).toContain("applied 3 step(s)")
    expect(await migrate(forVariant(), "plan")).toBe("-- no changes\n")
    expect(names().sort()).toEqual(["sl_orders", "sl_users", "sl_users_name_idx"])
  })

  it("plans a changed index and an added column on their own", async () => {
    await migrate(forVariant(), "up")

    const indexPlan = await migrate(forVariant({ unique: true }), "plan")
    expect(indexPlan).toContain('DROP INDEX IF EXISTS "sl_users_name_idx"')
    expect(indexPlan).toContain('CREATE UNIQUE INDEX "sl_users_name_idx"')
    expect(indexPlan.match(/^-- (?!destructive)/gm)).toHaveLength(2)
    expect(indexPlan).toContain("-- drop_index\n-- destructive\nDROP INDEX")
    expect(indexPlan.match(/^-- destructive$/gm)).toHaveLength(1)
    await migrate(forVariant({ unique: true }), "up")
    expect(await migrate(forVariant({ unique: true }), "plan")).toBe("-- no changes\n")

    const columnPlan = await migrate(forVariant({ unique: true, extra: true }), "plan")
    expect(columnPlan).toContain('ALTER TABLE "sl_users" ADD COLUMN "nick" text')
    expect(columnPlan.match(/^-- /gm)).toHaveLength(1)
    await migrate(forVariant({ unique: true, extra: true }), "up")
    expect(await migrate(forVariant({ unique: true, extra: true }), "plan")).toBe("-- no changes\n")
  })

  it("does not hide a changed default: SQLite cannot alter it and the printer says so", async () => {
    await migrate(forVariant(), "up")
    await expect(migrate(forVariant({ score: 3 }), "plan")).rejects.toThrow(
      /not supported in sqlite/,
    )
  })

  it("refuses to drop a hand-written table and index without --allow-destructive", async () => {
    await migrate(forVariant(), "up")
    db.exec("CREATE TABLE hand_table (id integer); CREATE INDEX hand_idx ON sl_users (score)")

    const error = await migrate(forVariant(), "up").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect((error as Error).message).toContain("table hand_table")
    expect((error as Error).message).toContain("index hand_idx")
    expect(names()).toContain("hand_table")

    const plan = await migrate(forVariant(), "plan")
    expect(plan).toContain('DROP TABLE IF EXISTS "hand_table"')
    expect(stderr).toContain("--allow-destructive")

    await migrate(forVariant(), "up", { "allow-destructive": true })
    expect(names()).not.toContain("hand_table")
    expect(names()).not.toContain("hand_idx")
    expect(await migrate(forVariant(), "plan")).toBe("-- no changes\n")
  })

  it("warns, and plans nothing, when the live table's constraints differ", async () => {
    db.exec('CREATE TABLE "sl_t" ("a" integer NOT NULL, CHECK (a > 9))')
    const cfg = config(() =>
      defineSchema({
        tables: {
          sl_t: defineTable(
            "sl_t",
            { a: integer().notNull() },
            { constraints: { checks: [{ expression: "a > 0" }] } },
          ),
        },
      }),
    )
    expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
    expect(stderr).toContain("sl_t")
    expect(stderr).toContain("constraints differ")
  })
})
