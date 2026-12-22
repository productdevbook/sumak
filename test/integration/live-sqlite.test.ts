import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { CliEnvironment } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void; exec(sql: string): void }
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { cliConfig, runMigrate } from "../cli/cli-config.ts"
import type { AnySchema } from "../cli/cli-config.ts"

let db: BetterSqlite3Database & { close(): void; exec(sql: string): void }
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

const config = (schema: () => AnySchema): CliEnvironment =>
  cliConfig({ dialect: "sqlite", driver: () => betterSqlite3Driver(db), schema })

const forVariant = (v: Variant = {}) => config(() => defineSchema({ tables: tables(v) }))

const migrate = async (
  cfg: CliEnvironment,
  sub: "push" | "plan",
  flags: Record<string, string | boolean> = {},
): Promise<string> => {
  stdout = ""
  stderr = ""
  await runMigrate(cfg, sub, sub === "push" ? { yes: true, ...flags } : flags)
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
    await migrate(forVariant(), "push")
    expect(stderr).toContain("applied 3 step(s)")
    expect(await migrate(forVariant(), "plan")).toBe("-- no changes\n")
    expect(names().sort()).toEqual(["sl_orders", "sl_users", "sl_users_name_idx"])
  })

  it("plans a changed index and an added column on their own", async () => {
    await migrate(forVariant(), "push")

    const indexPlan = await migrate(forVariant({ unique: true }), "plan")
    expect(indexPlan).toContain('DROP INDEX IF EXISTS "sl_users_name_idx"')
    expect(indexPlan).toContain('CREATE UNIQUE INDEX "sl_users_name_idx"')
    expect(indexPlan.match(/^-- /gm)).toHaveLength(2)
    expect(indexPlan).toContain("-- drop_index [destructive]\nDROP INDEX")
    expect(indexPlan.match(/\[destructive\]/g)).toHaveLength(1)
    await migrate(forVariant({ unique: true }), "push")
    expect(await migrate(forVariant({ unique: true }), "plan")).toBe("-- no changes\n")

    const columnPlan = await migrate(forVariant({ unique: true, extra: true }), "plan")
    expect(columnPlan).toContain('ALTER TABLE "sl_users" ADD COLUMN "nick" text')
    expect(columnPlan.match(/^-- /gm)).toHaveLength(1)
    await migrate(forVariant({ unique: true, extra: true }), "push")
    expect(await migrate(forVariant({ unique: true, extra: true }), "plan")).toBe("-- no changes\n")
  })

  it("rebuilds the table for a changed default, and then plans nothing", async () => {
    await migrate(forVariant(), "push")
    db.exec("INSERT INTO sl_users (id, name) VALUES (1, 'a')")
    await migrate(forVariant({ score: 3 }), "push")
    db.exec("INSERT INTO sl_users (id, name) VALUES (2, 'b')")
    expect(await betterSqlite3Driver(db).query("SELECT id, score FROM sl_users", [])).toEqual([
      { id: 1, score: 0 },
      { id: 2, score: 3 },
    ])
    expect(names()).toContain("sl_users_name_idx")
    expect(await migrate(forVariant({ score: 3 }), "plan")).toBe("-- no changes\n")
  })

  it("refuses to drop a hand-written table and index without --allow-destructive", async () => {
    await migrate(forVariant(), "push")
    db.exec("CREATE TABLE hand_table (id integer); CREATE INDEX hand_idx ON sl_users (score)")

    const error = await migrate(forVariant(), "push").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect((error as Error).message).toContain("table hand_table")
    expect((error as Error).message).toContain("index hand_idx")
    expect(names()).toContain("hand_table")

    const plan = await migrate(forVariant(), "plan")
    expect(plan).toContain('DROP TABLE IF EXISTS "hand_table"')
    expect(stderr).toContain("--allow-destructive")

    await migrate(forVariant(), "push", { "allow-destructive": true })
    expect(names()).not.toContain("hand_table")
    expect(names()).not.toContain("hand_idx")
    expect(await migrate(forVariant(), "plan")).toBe("-- no changes\n")
  })

  it("rebuilds a table whose constraints differ", async () => {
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
    db.exec("INSERT INTO sl_t (a) VALUES (10)")
    expect(await migrate(cfg, "plan")).toContain(
      'CREATE TABLE "__sumak_new_sl_t" ("a" integer NOT NULL, CHECK (a > 0))',
    )
    await migrate(cfg, "push")
    db.exec("INSERT INTO sl_t (a) VALUES (1)")
    expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
  })

  it("refuses a rebuild that converts text to numbers without --allow-destructive", async () => {
    db.exec("CREATE TABLE sl_codes (code text NOT NULL); INSERT INTO sl_codes VALUES ('007')")
    const cfg = config(() => defineSchema({ tables: { sl_codes: { code: integer().notNull() } } }))
    const code = async () => (await betterSqlite3Driver(db).query("SELECT * FROM sl_codes", []))[0]
    await expect(migrate(cfg, "push")).rejects.toThrow(/--allow-destructive[\s\S]*table sl_codes/)
    expect(await code()).toEqual({ code: "007" })
    await migrate(cfg, "push", { "allow-destructive": true })
    expect(await code()).toEqual({ code: 7 })
  })
})
