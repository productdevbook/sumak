import type { PGlite } from "@electric-sql/pglite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { parseArgs } from "../../src/cli/args.ts"
import type { CliEnvironment } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import type { Driver } from "../../src/driver/types.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { pgliteStatements } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import { cliConfig, runMigrate } from "./cli-config.ts"
import type { AnySchema, CliConfigOptions } from "./cli-config.ts"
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

const config = (schema: () => AnySchema, extra: Partial<CliConfigOptions> = {}): CliEnvironment =>
  cliConfig({ dialect: "pg", driver: () => recording(pgliteStatements(pg)), schema, ...extra })

const forSchema = (v: Variant = {}, extra: Partial<CliConfigOptions> = {}) =>
  config(() => buildSchema(v), extra)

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

const stepTypes = (plan: string): string[] =>
  plan
    .split("\n")
    .filter((l) => l.startsWith("-- "))
    .map((l) => l.slice(3).replace(/ \[.*$/, ""))

const summaryLine = /^\d+ statements?: .*\n$/
const findingLine = /^(?:warning|info): ([a-z-]+): .*\n/gm
const findingCodes = (): string[] => [...stderr.matchAll(findingLine)].map((m) => m[1]!)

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

    await migrate(cfg, "push")
    expect(stderr).toContain("applied 11 step(s)")
    expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
    expect(await scratchSchemas()).toEqual([])

    await migrate(cfg, "push")
    expect(stderr).toContain("schema already up to date")
  })

  const changes: [string, Variant, string[], string[]?][] = [
    ["an enum value", { enumValues: ["member", "admin", "owner"] }, ["alter_type_add_value"]],
    ["a column default", { scoreDefault: 5 }, ["alter_table"]],
    ["a check constraint", { checkMin: 1 }, ["alter_table", "alter_table"], ["check-not-valid"]],
    [
      "a foreign key action",
      { fkOnDelete: "SET NULL" },
      ["alter_table", "alter_table"],
      ["fk-not-valid"],
    ],
    [
      "an index",
      { indexUnique: true },
      ["drop_index", "create_index"],
      ["drop-index", "index-not-concurrent", "add-unique"],
    ],
    ["a view", { viewMin: 9 }, ["drop_view", "create_view"]],
    ["a function body", { settingKey: "app.role" }, ["create_function"]],
    ["a plpgsql function body", { rejectBlank: true }, ["create_function"]],
    ["a trigger", { triggerBefore: false }, ["drop_trigger", "create_trigger"]],
    ["row level security", { rls: "enable" }, ["alter_table"]],
    ["a policy", { policyOpen: true }, ["alter_policy"]],
  ]

  it.each(changes)(
    "plans only %s, applies it, then reports no changes",
    async (_, variant, steps, codes = []) => {
      await migrate(forSchema(), "push")

      const next = forSchema(variant)
      const plan = await migrate(next, "plan")
      expect(stepTypes(plan)).toEqual(steps)
      expect(findingCodes()).toEqual(codes)
      expect(stderr.replace(findingLine, "")).toMatch(summaryLine)

      await migrate(next, "push")
      expect(await migrate(next, "plan")).toBe("-- no changes\n")
      expect(await scratchSchemas()).toEqual([])
    },
  )

  it("prints the plan and applies nothing for `migrate --allow-destructive plan`", async () => {
    const parsed = parseArgs(["migrate", "--allow-destructive", "plan"])
    stdout = ""
    await runMigrate(forSchema(), parsed.positional[0]!, parsed.flags)
    expect(stepTypes(stdout)).toContain("create_table")
    expect(stdout).toContain("CREATE TABLE")
    expect(await exists("lcl_big_orders")).toBe(false)
    expect(await scratchSchemas()).toEqual([])
    expect(stderr).not.toContain("applied")
  })

  it("leaves live views, functions, triggers and policies alone when the schema declares only tables and enums", async () => {
    await migrate(forSchema(), "push")
    await pg.exec(`
      CREATE VIEW hand_view AS SELECT 1 AS x;
      CREATE FUNCTION hand_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
    `)
    const { tables, objects } = buildSchema()
    const tablesOnly = config(() => defineSchema({ tables, enums: objects.enums }))
    expect(await migrate(tablesOnly, "plan")).toBe("-- no changes\n")
    await migrate(tablesOnly, "push", { "allow-destructive": true })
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

    it("fails push without --allow-destructive, lists what would be dropped and changes nothing", async () => {
      const cfg = forSchema()
      await migrate(cfg, "push")
      await pg.exec(handWritten)
      log.length = 0

      const next = forSchema({ scoreDefault: 3 })
      const error = await migrate(next, "push").catch((e: unknown) => e)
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
      await migrate(forSchema(), "push")
      await pg.exec(handWritten)
      const plan = await migrate(forSchema({ scoreDefault: 3 }), "plan")
      expect(stepTypes(plan)).toEqual(
        expect.arrayContaining(["drop_table", "drop_view", "drop_function", "drop_type"]),
      )
      expect(stepTypes(plan)).toContain("alter_table")
      expect(plan).toContain("-- drop_table [destructive]\n")
      expect(plan).not.toContain("-- drop_view [destructive]\n")
      expect(stderr).toContain("--allow-destructive")
      expect(stderr).toContain("table hand_table")
    })

    it("drops them with --allow-destructive and then reports no changes", async () => {
      const cfg = forSchema()
      await migrate(cfg, "push")
      await pg.exec(handWritten)
      await migrate(cfg, "push", { "allow-destructive": true })
      expect(await exists("hand_table")).toBe(false)
      expect(await exists("hand_view")).toBe(false)
      expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
    })

    it("treats a changed constraint as a replacement, not a removal", async () => {
      await migrate(forSchema(), "push")
      await expect(migrate(forSchema({ checkMin: 2 }), "push")).resolves.toBeDefined()
      expect(stderr).toContain("applied")
    })

    it("lists a column and an index the schema no longer has", async () => {
      await migrate(forSchema(), "push")
      await pg.exec(`
        ALTER TABLE lcl_users ADD COLUMN legacy text;
        CREATE INDEX hand_idx ON lcl_users (name);
      `)
      const error = await migrate(forSchema(), "push").catch((e: unknown) => e)
      expect((error as Error).message).toContain("column lcl_users.legacy")
      expect((error as Error).message).toContain("index hand_idx")
    })
  })

  it("rebuilds an enum only with migrate.enumRebuild and --allow-destructive", async () => {
    const withMoods = (values: [string, ...string[]], extra: Partial<CliConfigOptions> = {}) => {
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
    await migrate(withMoods(["sad", "ok"]), "push")
    await pg.exec("INSERT INTO lcl_moods (mood) VALUES ('ok')")

    await expect(migrate(withMoods(["ok"]), "push", { "allow-destructive": true })).rejects.toThrow(
      /enumRebuild/,
    )
    const refused = await migrate(withMoods(["ok"], rebuild), "push").catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(CliError)
    expect((refused as Error).message).toContain("enum lcl_mood")
    expect((refused as Error).message).toContain("--allow-destructive")

    await migrate(withMoods(["ok"], rebuild), "push", { "allow-destructive": true })
    expect(await migrate(withMoods(["ok"], rebuild), "plan")).toBe("-- no changes\n")
    expect((await pg.query("SELECT mood::text AS mood FROM lcl_moods")).rows).toEqual([
      { mood: "ok" },
    ])
  })

  it("takes the advisory lock before reading the live schema and releases it after the last step", async () => {
    const cfg = forSchema()
    await migrate(cfg, "push")
    log.length = 0
    await migrate(forSchema({ scoreDefault: 8 }), "push")
    const lock = log.findIndex((s) => s.includes("pg_try_advisory_lock"))
    const firstRead = log.findIndex((s) => s.includes("pg_attribute"))
    const lastStep = log.findLastIndex((s) => s.includes("SET DEFAULT 8"))
    const unlock = log.findIndex((s) => s.includes("pg_advisory_unlock"))
    expect(lock).toBeGreaterThanOrEqual(0)
    expect(lock).toBeLessThan(firstRead)
    expect(lastStep).toBeLessThan(unlock)
  })

  it("does not take the lock for plan, or for push with --no-lock", async () => {
    await migrate(forSchema(), "plan")
    await migrate(forSchema(), "push", { lock: false })
    expect(log.some((s) => s.includes("advisory"))).toBe(false)
  })

  it("removes the scratch schema when reading the live schema fails", async () => {
    await pg.exec("CREATE TABLE lcl_users (id int)")
    const failing = config(() => buildSchema({ viewMin: 1 }), {
      driver: () => {
        const inner = recording(pgliteStatements(pg))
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
    await migrate(cfg, "push")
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

    await pg.exec("ALTER TABLE app.lcl_users ADD COLUMN a int, ADD COLUMN b int")
    expect(stepTypes(await migrate(cfg, "plan"))).toEqual(["alter_table"])
    expect(stderr).toContain(
      "drop column lcl_users.a: 0 rows, 0 not null\ndrop column lcl_users.b: 0 rows, 0 not null\n1 statement: 1 alter_table; 1 destructive\n",
    )
    await pg.exec("ALTER TABLE app.lcl_users DROP COLUMN a, DROP COLUMN b")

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
    await migrate(withComment, "push")
    expect(stderr).not.toContain("comments")
    await migrate(withComment, "plan")
    expect(stderr).toContain("comments")
  })
})
