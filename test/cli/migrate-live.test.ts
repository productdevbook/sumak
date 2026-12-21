import type { PGlite } from "@electric-sql/pglite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { parseArgs } from "../../src/cli/args.ts"
import { generateCommand } from "../../src/cli/commands/generate.ts"
import { migrateCommand } from "../../src/cli/commands/migrate.ts"
import type { SchemaSource, CliConfig } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import { buildSchema } from "./live-fixture.ts"
import type { Variant } from "./live-fixture.ts"

let pg: PGlite
let stdout: string
let stderr: string
let log: string[]

beforeEach(async () => {
  pg = await sharedPglite()
  stdout = ""
  stderr = ""
  log = []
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
})

function recording(inner: Driver): Driver {
  return {
    ...inner,
    query(sql, params, options) {
      log.push(sql)
      return inner.query(sql, params, options)
    },
    execute(sql, params, options) {
      log.push(sql)
      return inner.execute(sql, params, options)
    },
  }
}

const config = (schema: () => SchemaSource, extra: Partial<CliConfig> = {}): CliConfig => ({
  dialect: "pg",
  driver: () => recording(pgliteDriver(pg)),
  schema,
  ...extra,
})

const forSchema = (v: Variant = {}, extra: Partial<CliConfig> = {}) =>
  config(() => buildSchema(v), extra)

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

const stepTypes = (plan: string): string[] =>
  plan
    .split("\n")
    .filter((l) => l.startsWith("-- ") && l !== "-- destructive")
    .map((l) => l.slice(3))

const scratchSchemas = async (): Promise<string[]> =>
  (
    await pg.query<{ nspname: string }>(
      "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'sumak_scratch%'",
    )
  ).rows.map((r) => r.nspname)

const exists = async (relname: string): Promise<boolean> =>
  (await pg.query("SELECT 1 FROM pg_class WHERE relname = $1", [relname])).rows.length > 0

describe("sumak migrate against a live PostgreSQL database", () => {
  it("creates every object on an empty database, then reports no changes", async () => {
    const cfg = forSchema()
    const plan = await migrate(cfg, "plan")
    expect(stepTypes(plan)).toEqual([
      "create_type_enum",
      "create_table",
      "create_table",
      "create_table",
      "create_index",
      "create_function",
      "create_function",
      "create_view",
      "create_trigger",
      "alter_table",
      "create_policy",
    ])

    await migrate(cfg, "up")
    expect(stderr).toContain("applied 11 step(s)")
    expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
    expect(await scratchSchemas()).toEqual([])

    await migrate(cfg, "up")
    expect(stderr).toContain("schema already up to date")
  })

  const changes: [string, Variant, string[]][] = [
    ["an enum value", { enumValues: ["member", "admin", "owner"] }, ["alter_type_add_value"]],
    ["a column default", { scoreDefault: 5 }, ["alter_table"]],
    ["a check constraint", { checkMin: 1 }, ["alter_table", "alter_table"]],
    ["a foreign key action", { fkOnDelete: "SET NULL" }, ["alter_table", "alter_table"]],
    ["an index", { indexUnique: true }, ["drop_index", "create_index"]],
    ["a view", { viewMin: 9 }, ["drop_view", "create_view"]],
    ["a function body", { settingKey: "app.role" }, ["create_function"]],
    ["a plpgsql function body", { rejectBlank: true }, ["create_function"]],
    ["a trigger", { triggerBefore: false }, ["drop_trigger", "create_trigger"]],
    ["row level security", { rls: "enable" }, ["alter_table"]],
    ["a policy", { policyOpen: true }, ["alter_policy"]],
  ]

  it.each(changes)(
    "plans only %s, applies it, then reports no changes",
    async (_, variant, steps) => {
      await migrate(forSchema(), "up")

      const next = forSchema(variant)
      const plan = await migrate(next, "plan")
      expect(stepTypes(plan)).toEqual(steps)
      expect(stderr).toBe("")

      await migrate(next, "up")
      expect(await migrate(next, "plan")).toBe("-- no changes\n")
      expect(await scratchSchemas()).toEqual([])
    },
  )

  it("prints the plan and applies nothing for `migrate --allow-destructive plan`", async () => {
    const parsed = parseArgs(["migrate", "--allow-destructive", "plan"])
    stdout = ""
    await migrateCommand(forSchema(), { flags: parsed.flags, positional: parsed.positional })
    expect(stepTypes(stdout)).toContain("create_table")
    expect(stdout).toContain("CREATE TABLE")
    expect(await exists("lcl_big_orders")).toBe(false)
    expect(await scratchSchemas()).toEqual([])
    expect(stderr).not.toContain("applied")
  })

  it("keeps the schema objects when config.schema() returns a sumak() instance", async () => {
    await migrate(forSchema(), "up")
    const viaInstance = config(() =>
      sumak({ dialect: pgDialect(), schema: buildSchema({ viewMin: 9 }) }),
    )
    expect(stepTypes(await migrate(viaInstance, "plan"))).toEqual(["drop_view", "create_view"])
  })

  it("leaves live views, functions, triggers and policies alone when the schema declares only tables and enums", async () => {
    await migrate(forSchema(), "up")
    await pg.exec(`
      CREATE VIEW hand_view AS SELECT 1 AS x;
      CREATE FUNCTION hand_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
    `)
    const { tables, objects } = buildSchema()
    const tablesOnly = config(() => defineSchema({ tables, enums: objects.enums }))
    expect(await migrate(tablesOnly, "plan")).toBe("-- no changes\n")
    await migrate(tablesOnly, "up", { "allow-destructive": true })
    expect(await exists("hand_view")).toBe(true)
    expect(await exists("lcl_big_orders")).toBe(true)
    expect(
      (await pg.query("SELECT 1 FROM pg_proc WHERE proname IN ('hand_fn', 'lcl_me')")).rows,
    ).toHaveLength(2)
  })

  describe("objects that are not in the schema", () => {
    const handWritten = `
      CREATE TABLE hand_table (id int);
      CREATE VIEW hand_view AS SELECT 1 AS x;
      CREATE FUNCTION hand_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
      CREATE TYPE hand_enum AS ENUM ('a');
    `

    it("fails up without --allow-destructive, lists what would be dropped and changes nothing", async () => {
      const cfg = forSchema()
      await migrate(cfg, "up")
      await pg.exec(handWritten)
      log.length = 0

      const next = forSchema({ scoreDefault: 3 })
      const error = await migrate(next, "up").catch((e: unknown) => e)
      expect(error).toBeInstanceOf(CliError)
      const message = (error as Error).message
      expect(message).toContain("--allow-destructive")
      for (const item of [
        "table hand_table",
        "enum hand_enum",
        "view hand_view",
        "function hand_fn()",
      ]) {
        expect(message).toContain(item)
      }
      expect(message).not.toContain("lcl_")

      expect(log.some((s) => /^\s*COMMIT/i.test(s))).toBe(false)
      expect(await exists("hand_table")).toBe(true)
      expect(await exists("hand_view")).toBe(true)
      const score = await pg.query<{ d: string }>(
        "SELECT pg_get_expr(adbin, adrelid) AS d FROM pg_attrdef WHERE adrelid = 'lcl_users'::regclass AND adnum = 4",
      )
      expect(score.rows[0]!.d).toBe("0")
      expect(await scratchSchemas()).toEqual([])
    })

    it("prints the full plan and warns on stderr for plan", async () => {
      await migrate(forSchema(), "up")
      await pg.exec(handWritten)
      const plan = await migrate(forSchema({ scoreDefault: 3 }), "plan")
      expect(stepTypes(plan)).toEqual(
        expect.arrayContaining(["drop_table", "drop_view", "drop_function", "drop_type"]),
      )
      expect(stepTypes(plan)).toContain("alter_table")
      expect(plan).toContain("-- drop_table\n-- destructive\n")
      expect(plan).not.toContain("-- drop_view\n-- destructive\n")
      expect(stderr).toContain("--allow-destructive")
      expect(stderr).toContain("table hand_table")
    })

    it("drops them with --allow-destructive and then reports no changes", async () => {
      const cfg = forSchema()
      await migrate(cfg, "up")
      await pg.exec(handWritten)
      await migrate(cfg, "up", { "allow-destructive": true })
      expect(await exists("hand_table")).toBe(false)
      expect(await exists("hand_view")).toBe(false)
      expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
    })

    it("treats a changed constraint as a replacement, not a removal", async () => {
      await migrate(forSchema(), "up")
      await expect(migrate(forSchema({ checkMin: 2 }), "up")).resolves.toBeDefined()
      expect(stderr).toContain("applied")
    })

    it("lists a column and an index the schema no longer has", async () => {
      await migrate(forSchema(), "up")
      await pg.exec(`
        ALTER TABLE lcl_users ADD COLUMN legacy text;
        CREATE INDEX hand_idx ON lcl_users (name);
      `)
      const error = await migrate(forSchema(), "up").catch((e: unknown) => e)
      expect((error as Error).message).toContain("column lcl_users.legacy")
      expect((error as Error).message).toContain("index hand_idx")
    })
  })

  it("rebuilds an enum only with migrate.enumRebuild and --allow-destructive", async () => {
    const withMoods = (values: [string, ...string[]], extra: Partial<CliConfig> = {}) => {
      const mood = namedEnum("lcl_mood", values)
      return config(
        () =>
          defineSchema({
            tables: { lcl_moods: { id: serial().primaryKey(), mood: mood.column() } },
            enums: [mood],
          }),
        extra,
      )
    }
    const rebuild = { migrate: { enumRebuild: true } }
    await migrate(withMoods(["sad", "ok"]), "up")
    await pg.exec("INSERT INTO lcl_moods (mood) VALUES ('ok')")

    await expect(migrate(withMoods(["ok"]), "up", { "allow-destructive": true })).rejects.toThrow(
      /enumRebuild/,
    )
    const refused = await migrate(withMoods(["ok"], rebuild), "up").catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(CliError)
    expect((refused as Error).message).toContain("enum lcl_mood")
    expect((refused as Error).message).toContain("--allow-destructive")

    await migrate(withMoods(["ok"], rebuild), "up", { "allow-destructive": true })
    expect(await migrate(withMoods(["ok"], rebuild), "plan")).toBe("-- no changes\n")
    expect((await pg.query("SELECT mood::text AS mood FROM lcl_moods")).rows).toEqual([
      { mood: "ok" },
    ])
  })

  it("takes the advisory lock before reading the live schema and releases it after the last step", async () => {
    const cfg = forSchema()
    await migrate(cfg, "up")
    log.length = 0
    await migrate(forSchema({ scoreDefault: 8 }), "up")
    const lock = log.findIndex((s) => s.includes("pg_try_advisory_lock"))
    const firstRead = log.findIndex((s) => s.includes("pg_attribute"))
    const lastStep = log.findLastIndex((s) => s.includes("SET DEFAULT 8"))
    const unlock = log.findIndex((s) => s.includes("pg_advisory_unlock"))
    expect(lock).toBeGreaterThanOrEqual(0)
    expect(lock).toBeLessThan(firstRead)
    expect(lastStep).toBeLessThan(unlock)
  })

  it("does not take the lock for plan, or for up with --no-lock", async () => {
    await migrate(forSchema(), "plan")
    await migrate(forSchema(), "up", { lock: false })
    expect(log.some((s) => s.includes("advisory"))).toBe(false)
  })

  it("removes the scratch schema when reading the live schema fails", async () => {
    await pg.exec("CREATE TABLE lcl_users (id int)")
    const failing = config(() => buildSchema({ viewMin: 1 }), {
      driver: () => {
        const inner = recording(pgliteDriver(pg))
        return {
          ...inner,
          execute: (sql, params, options) => {
            if (/CREATE OR REPLACE FUNCTION|CREATE FUNCTION "lcl_me"/.test(sql)) {
              throw new Error("boom")
            }
            return inner.execute(sql, params, options)
          },
        }
      },
    })
    await expect(migrate(failing, "plan")).rejects.toThrow("boom")
    expect(await scratchSchemas()).toEqual([])
    expect(await exists("lcl_orders")).toBe(false)
  })

  it("reads and migrates the namespace named in the config", async () => {
    await pg.exec("CREATE SCHEMA app")
    const cfg = forSchema({}, { namespace: "app" })
    await migrate(cfg, "up")
    expect(
      (
        await pg.query(
          "SELECT 1 FROM pg_tables WHERE schemaname = 'app' AND tablename = 'lcl_users'",
        )
      ).rows,
    ).toHaveLength(1)
    expect(
      (await pg.query("SELECT 1 FROM pg_tables WHERE schemaname = 'public'")).rows,
    ).toHaveLength(0)
    expect(await migrate(cfg, "plan")).toBe("-- no changes\n")

    expect(
      stepTypes(await migrate(forSchema({ scoreDefault: 4 }, { namespace: "app" }), "plan")),
    ).toEqual(["alter_table"])
  })

  it("warns about declarations it cannot compare with the live database", async () => {
    const withComment = config(() =>
      defineSchema({
        tables: {
          lcl_note: {
            id: serial().primaryKey(),
            item: text().notNull().comment("what was audited"),
          },
        },
      }),
    )
    await migrate(withComment, "up")
    expect(stderr).not.toContain("comments")
    await migrate(withComment, "plan")
    expect(stderr).toContain("comments")
  })
})

describe("sumak generate against a live PostgreSQL database", () => {
  const generate = async (
    cfg: CliConfig,
    flags: Record<string, string | boolean> = {},
  ): Promise<string> => {
    stdout = ""
    stderr = ""
    await generateCommand(cfg, { flags, positional: [] })
    return stdout
  }

  it("emits every statement for an empty database and none once it is up to date", async () => {
    const cfg = forSchema()
    const first = await generate(cfg)
    expect(first).toContain('CREATE TYPE "lcl_role"')
    expect(first).toContain("CREATE POLICY")

    await migrate(cfg, "up")
    const second = await generate(cfg)
    expect(second.replace(/^--.*\n/gm, "").trim()).toBe("")
  })

  it("emits only the change for a changed schema", async () => {
    await migrate(forSchema(), "up")
    const sql = await generate(forSchema({ scoreDefault: 6 }))
    expect(sql).toContain('ALTER TABLE "lcl_users" ALTER COLUMN "score" SET DEFAULT 6')
    expect(sql.match(/;\n/g)).toHaveLength(1)
  })

  it("refuses to write a file that drops live objects without --allow-destructive", async () => {
    await migrate(forSchema(), "up")
    await pg.exec("CREATE TABLE hand_table (id int)")
    await expect(generate(forSchema())).rejects.toBeInstanceOf(CliError)
    expect(await generate(forSchema(), { "allow-destructive": true })).toContain(
      'DROP TABLE IF EXISTS "hand_table"',
    )
  })
})
