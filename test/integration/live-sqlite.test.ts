import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { generateCommand } from "../../src/cli/commands/generate.ts"
import { migrateCommand } from "../../src/cli/commands/migrate.ts"
import type { CliConfig } from "../../src/cli/config.ts"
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

const config = (schema: CliConfig["schema"]): CliConfig => ({
  dialect: "sqlite",
  driver: () => betterSqlite3Driver(db),
  schema,
})

const forVariant = (v: Variant = {}) => config(() => defineSchema({ tables: tables(v) }))

const migrate = async (
  cfg: CliConfig,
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

  it("rebuilds the table for a changed default, and then plans nothing", async () => {
    await migrate(forVariant(), "up")
    db.exec("INSERT INTO sl_users (id, name) VALUES (1, 'a')")
    await migrate(forVariant({ score: 3 }), "up")
    db.exec("INSERT INTO sl_users (id, name) VALUES (2, 'b')")
    expect(await betterSqlite3Driver(db).query("SELECT id, score FROM sl_users", [])).toEqual([
      { id: 1, score: 0 },
      { id: 2, score: 3 },
    ])
    expect(names()).toContain("sl_users_name_idx")
    expect(await migrate(forVariant({ score: 3 }), "plan")).toBe("-- no changes\n")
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
    await migrate(cfg, "up")
    db.exec("INSERT INTO sl_t (a) VALUES (1)")
    expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
  })

  it("refuses a rebuild that converts text to numbers without --allow-destructive", async () => {
    db.exec("CREATE TABLE sl_codes (code text NOT NULL); INSERT INTO sl_codes VALUES ('007')")
    const cfg = config(() => defineSchema({ tables: { sl_codes: { code: integer().notNull() } } }))
    const code = async () => (await betterSqlite3Driver(db).query("SELECT * FROM sl_codes", []))[0]
    await expect(migrate(cfg, "up")).rejects.toThrow(/--allow-destructive[\s\S]*table sl_codes/)
    await expect(generateCommand(cfg, { flags: {}, positional: [] })).rejects.toThrow(CliError)
    expect(await code()).toEqual({ code: "007" })
    await migrate(cfg, "up", { "allow-destructive": true })
    expect(await code()).toEqual({ code: 7 })
  })

  it("generates a script that rebuilds the table on its own", async () => {
    await migrate(forVariant(), "up")
    db.exec("PRAGMA foreign_keys = ON; INSERT INTO sl_users (id, name) VALUES (1, 'a')")
    db.exec("INSERT INTO sl_orders VALUES (1, 1, 1, 1)")
    stdout = ""
    await generateCommand(forVariant({ score: 3 }), { flags: {}, positional: [] })
    const lines = stdout.split("\n").filter((l) => /^(PRAGMA|BEGIN|COMMIT)/.test(l))
    expect(lines).toEqual([
      "PRAGMA foreign_keys = OFF;",
      "BEGIN IMMEDIATE;",
      "PRAGMA legacy_alter_table = ON;",
      "PRAGMA legacy_alter_table = OFF;",
      "PRAGMA foreign_key_check;",
      "COMMIT;",
      "PRAGMA foreign_keys = ON;",
    ])
    db.exec(stdout)
    expect(await migrate(forVariant({ score: 3 }), "plan")).toBe("-- no changes\n")
    expect(await betterSqlite3Driver(db).query("SELECT order_no FROM sl_orders", [])).toEqual([
      { order_no: 1 },
    ])
  })

  describe("a generated script in a shell that goes on after an error", () => {
    const required = config(() =>
      defineSchema({
        tables: {
          sl_a: { id: integer().primaryKey(), v: text().notNull() },
          sl_b: { id: integer().primaryKey(), v: text().notNull() },
        },
      }),
    )
    const generated = async (): Promise<string> => {
      stdout = ""
      await generateCommand(required, { flags: {}, positional: [] })
      return stdout
    }
    const withoutBail = (script: string): string[] =>
      script.split(";\n").flatMap((statement) => {
        try {
          db.exec(statement)
          return []
        } catch (error) {
          return [(error as Error).message]
        }
      })
    const rows = (table: string) =>
      betterSqlite3Driver(db).query(`SELECT id, v FROM ${table} ORDER BY id`, [])

    beforeEach(() => {
      db.exec(`
        CREATE TABLE sl_a (id integer PRIMARY KEY NOT NULL, v text);
        CREATE TABLE sl_b (id integer PRIMARY KEY NOT NULL, v text);
        INSERT INTO sl_a VALUES (1, 'a');
        INSERT INTO sl_b VALUES (1, 'b');
      `)
    })

    it("runs without an error when every row arrives", async () => {
      expect(withoutBail(await generated())).toEqual([])
      expect(await rows("sl_a")).toEqual([{ id: 1, v: "a" }])
      expect(await rows("sl_b")).toEqual([{ id: 1, v: "b" }])
      expect(names().sort()).toEqual(["sl_a", "sl_b"])
      expect(await migrate(required, "plan")).toBe("-- no changes\n")
    })

    it("keeps the old table of every copy that fails", async () => {
      db.exec("INSERT INTO sl_a VALUES (2, NULL); INSERT INTO sl_b VALUES (2, NULL)")
      const errors = withoutBail(await generated())
      expect(errors.some((e) => e.includes("NOT NULL constraint failed"))).toBe(true)
      expect(errors).toContain("no such table: __sumak_old_sl_a")
      expect(errors).toContain("no such table: __sumak_old_sl_b")
      expect(await rows("sl_a")).toEqual([
        { id: 1, v: "a" },
        { id: 2, v: null },
      ])
      expect(await rows("sl_b")).toEqual([
        { id: 1, v: "b" },
        { id: 2, v: null },
      ])
      expect(names().sort()).toEqual(["sl_a", "sl_b"])
    })

    it("keeps both tables when only the first copy fails", async () => {
      db.exec("INSERT INTO sl_a VALUES (2, NULL)")
      withoutBail(await generated())
      expect(await rows("sl_a")).toHaveLength(2)
      expect(await rows("sl_b")).toEqual([{ id: 1, v: "b" }])
      expect(names().sort()).toEqual(["sl_a", "sl_b"])
    })

    it("keeps the old table when the new one is not created", async () => {
      const script = await generated()
      const broken = script.replace(
        'CREATE TABLE "__sumak_new_sl_a"',
        'CREATE NOTHING "__sumak_new_sl_a"',
      )
      expect(broken).not.toBe(script)
      withoutBail(broken)
      expect(await rows("sl_a")).toEqual([{ id: 1, v: "a" }])
      expect(names().sort()).toEqual(["sl_a", "sl_b"])
    })

    it("is refused when it would lose a clause a schema cannot declare", async () => {
      db.exec("DROP TABLE sl_b")
      db.exec(
        "CREATE TABLE sl_b (id integer PRIMARY KEY NOT NULL, v text UNIQUE ON CONFLICT IGNORE)",
      )
      const unique = config(() =>
        defineSchema({
          tables: {
            sl_a: { id: integer().primaryKey(), v: text() },
            sl_b: { id: integer().primaryKey(), v: text().unique().notNull() },
          },
        }),
      )
      stdout = ""
      await expect(generateCommand(unique, { flags: {}, positional: [] })).rejects.toThrow(
        'cannot generate the rebuild, column "v" of "sl_b" would lose ON CONFLICT IGNORE',
      )
      expect(stdout).toBe("")
    })
  })
})
