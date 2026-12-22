import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { createView } from "../../../src/builder/ddl/create-view.ts"
import type { Flags } from "../../../src/cli/args.ts"
import type { CliEnvironment } from "../../../src/cli/config.ts"
import { CliError } from "../../../src/cli/errors.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { sql } from "../../../src/query/sql.ts"
import { ColumnBuilder, integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { sumak } from "../../../src/sumak.ts"
import { cliConfig, runMigrate } from "../../cli/cli-config.ts"
import type { CliConfigOptions } from "../../cli/cli-config.ts"
import { liveMssqlDialect, liveMysqlDialect } from "../../helpers/live-server.ts"

export interface Connection {
  driver: Driver
  exec(sql: string): Promise<void>
  tables(): Promise<string[]>
  views(): Promise<string[]>
  close(): Promise<void>
}

export interface LiveTarget {
  dialect: "mysql" | "mssql"
  enabled: boolean
  connect(): Promise<Connection>
  reset(conn: Connection): Promise<void>
  /** SQL Server stores a view's text, so a changed view is detected; MySQL rewrites it. */
  comparesViews: boolean
  scratchLeft(conn: Connection): Promise<boolean>
}

export interface Variant {
  scoreDefault?: number
  checkMin?: number
  fkOnDelete?: "CASCADE" | "SET NULL" | "NO ACTION"
  indexUnique?: boolean
  viewMin?: number
  nameLength?: number
  nameNullable?: boolean
  extraColumn?: boolean
  uniqueQty?: boolean
  renamed?: boolean
}

const tablesFor = (v: Variant, dialect: "mysql" | "mssql") => ({
  lcs_users: {
    id: integer().primaryKey(),
    [(v.renamed ? "mail" : "email") as "email"]: varchar(100).notNull().unique(),
    name: v.nameNullable ? varchar(v.nameLength ?? 100) : varchar(v.nameLength ?? 100).notNull(),
    created: new ColumnBuilder(dialect === "mysql" ? "timestamp" : "datetime2")
      .notNull()
      .defaultTo(sql`CURRENT_TIMESTAMP`),
    score: integer()
      .notNull()
      .defaultTo(v.scoreDefault ?? 0),
    ...(v.extraColumn ? { nickname: varchar(50) } : {}),
  },
  [(v.renamed ? "lcs_log" : "lcs_audit") as "lcs_audit"]: {
    id: integer().primaryKey(),
    item: varchar(100).notNull(),
    user_id: integer().references("lcs_users", "id"),
  },
  lcs_orders: defineTable(
    "lcs_orders",
    {
      order_no: integer().notNull(),
      line_no: integer().notNull(),
      qty: integer().notNull(),
      [(v.renamed ? "buyer_id" : "user_id") as "user_id"]: integer().notNull(),
    },
    {
      constraints: {
        primaryKey: ["order_no", "line_no"],
        uniques: [
          v.uniqueQty
            ? ["order_no", "qty"]
            : ["order_no", v.renamed ? "buyer_id" : "user_id", "qty"],
        ],
        checks: [
          { name: "lcs_qty_ck", expression: `qty > ${v.checkMin ?? 0}` },
          { expression: "line_no > 0" },
        ],
        foreignKeys: [
          {
            name: "lcs_orders_user_fk",
            columns: [v.renamed ? "buyer_id" : "user_id"],
            references: { table: "lcs_users", columns: ["id"] },
            onDelete: v.fkOnDelete ?? "CASCADE",
          },
        ],
      },
      indexes: [{ name: "lcs_orders_qty_idx", columns: ["qty"], unique: v.indexUnique ?? false }],
    },
  ),
})

export function buildSchema(dialect: "mysql" | "mssql", v: Variant = {}) {
  const tables = tablesFor(v, dialect)
  const probe = sumak({
    dialect: dialect === "mysql" ? liveMysqlDialect() : liveMssqlDialect(),
    schema: defineSchema({ tables }),
  })
  const view = createView("lcs_big_orders")
    .asSelect(
      probe
        .selectFrom("lcs_orders")
        .select("order_no")
        .where(() => sql<boolean>`qty > ${sql.lit(v.viewMin ?? 5)}`)
        .build(),
    )
    .build()
  return defineSchema({ tables, views: { lcs_big_orders: view } })
}

const stepTypes = (plan: string): string[] =>
  plan
    .split("\n")
    .filter((l) => l.startsWith("-- "))
    .map((l) => l.slice(3).replace(/ \[.*$/, ""))

const summaryLine = /^\d+ statements?: .*\n$/
const findingLine = /^(?:warning|info): ([a-z-]+): .*\n/gm

export function describeLiveCli(target: LiveTarget): void {
  const { dialect } = target
  describe.skipIf(!target.enabled)(`sumak migrate against a live ${dialect} server`, () => {
    let conn: Connection
    let stdout = ""
    let stderr = ""
    let log: string[] = []

    beforeAll(async () => {
      conn = await target.connect()
    })
    afterAll(async () => {
      await conn?.close()
    })
    beforeEach(async () => {
      await target.reset(conn)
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

    const wrap = (inner: Driver, onExecute?: (sql: string) => void): Driver => ({
      ...inner,
      query(sql, params, options) {
        log.push(sql)
        return inner.query(sql, params, options)
      },
      execute(sql, params, options) {
        log.push(sql)
        onExecute?.(sql)
        return inner.execute(sql, params, options)
      },
      ...(inner.transaction
        ? {
            transaction: (fn, options) =>
              inner.transaction!((tx) => fn(wrap(tx, onExecute)), options),
          }
        : {}),
      ...(inner.pin
        ? {
            pin: (fn, options) => inner.pin!((conn) => fn(wrap(conn, onExecute)), options),
          }
        : {}),
    })
    const recording = (inner: Driver): Driver => wrap(inner)

    const config = (v: Variant = {}, extra: Partial<CliConfigOptions> = {}): CliEnvironment =>
      cliConfig({
        dialect,
        driver: () => recording(conn.driver),
        schema: () => buildSchema(dialect, v),
        ...extra,
      })

    const migrate = async (
      cfg: CliEnvironment,
      sub: "push" | "plan",
      flags: Flags = {},
    ): Promise<string> => {
      stdout = ""
      stderr = ""
      const defaults: Record<string, boolean> = sub === "push" ? { lock: false, yes: true } : {}
      await runMigrate(cfg, sub, { ...defaults, ...flags })
      return stdout
    }

    it("creates every object on an empty database, then reports no changes", async () => {
      const cfg = config()
      const plan = await migrate(cfg, "plan")
      expect(stepTypes(plan)).toEqual([
        "create_table",
        "create_table",
        "create_table",
        "create_index",
        "create_view",
      ])

      await migrate(cfg, "push")
      expect(stderr).toContain("applied 5 step(s)")
      expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
      expect(await target.scratchLeft(conn)).toBe(false)

      await migrate(cfg, "push")
      expect(stderr).toContain("schema already up to date")
    })

    it("creates a column-level foreign key that the database enforces", async () => {
      await migrate(config(), "push")
      await conn.exec("INSERT INTO lcs_users (id, email, name, score) VALUES (1, 'a@x.io', 'a', 0)")
      await conn.exec("INSERT INTO lcs_audit (id, item, user_id) VALUES (1, 'ok', 1)")
      await expect(
        conn.exec("INSERT INTO lcs_audit (id, item, user_id) VALUES (2, 'bad', 999)"),
      ).rejects.toThrow(/foreign key/i)
    })

    const quiet = (s: string): string =>
      s.replace(/^warning: view "lcs_big_orders" not compared.*\n/gm, "")

    const rewrites = ["table-rewrite"]
    const changes: [string, Variant, string[], boolean, string[]?][] = [
      ["a column default", { scoreDefault: 5 }, ["alter_table"], false],
      ["a column type", { nameLength: 200 }, ["alter_table"], false, rewrites],
      ["a column nullability", { nameNullable: true }, ["alter_table"], false],
      ["a new column", { extraColumn: true }, ["alter_table"], false],
      ["a check constraint", { checkMin: 1 }, ["alter_table", "alter_table"], false],
      [
        "a foreign key action",
        { fkOnDelete: "NO ACTION" },
        ["alter_table", "alter_table"],
        false,
        dialect === "mysql" ? rewrites : [],
      ],
      [
        "a unique constraint",
        { uniqueQty: true },
        ["alter_table", "alter_table"],
        true,
        ["add-unique"],
      ],
      [
        "an index",
        { indexUnique: true },
        ["drop_index", "create_index"],
        false,
        ["drop-index", "add-unique"],
      ],
    ]

    it.each(changes)(
      "plans only %s, applies it, then reports no changes",
      async (_, variant, steps, replacesUnnamed, codes = []) => {
        await migrate(config(), "push")

        const next = config(variant)
        const plan = await migrate(next, "plan")
        expect(stepTypes(plan)).toEqual(steps)
        expect([...quiet(stderr).matchAll(findingLine)].map((m) => m[1])).toEqual(codes)
        if (replacesUnnamed) expect(quiet(stderr)).toContain("--allow-destructive")
        else expect(quiet(stderr).replace(findingLine, "")).toMatch(summaryLine)

        await migrate(next, "push", replacesUnnamed ? { "allow-destructive": true } : {})
        expect(await migrate(next, "plan")).toBe("-- no changes\n")
        expect(await target.scratchLeft(conn)).toBe(false)
      },
    )

    it(`${target.comparesViews ? "plans a changed view" : "does not compare a view that exists"}`, async () => {
      await migrate(config(), "push")
      const plan = await migrate(config({ viewMin: 9 }), "plan")
      if (target.comparesViews) {
        expect(stepTypes(plan)).toEqual(["drop_view", "create_view"])
        await migrate(config({ viewMin: 9 }), "push")
        expect(await migrate(config({ viewMin: 9 }), "plan")).toBe("-- no changes\n")
      } else {
        expect(plan).toBe("-- no changes\n")
        expect(stderr).toBe(
          'warning: view "lcs_big_orders" not compared; pass --recreate-views to recreate it\n',
        )
        const recreate = await migrate(config({ viewMin: 9 }), "plan", { "recreate-views": true })
        expect(stepTypes(recreate)).toEqual(["drop_view", "create_view"])
        expect(recreate).toContain("qty > 9")
        expect(stderr).toBe("2 statements: 1 drop_view, 1 create_view\n")
        await migrate(config({ viewMin: 9 }, { migrate: { recreateViews: true } }), "push")
        expect(await conn.views()).toContain("lcs_big_orders")
      }
    })

    it("renames a table and columns that keys use, and keeps the rows", async () => {
      await migrate(config(), "push")
      await conn.exec("INSERT INTO lcs_users (id, email, name, score) VALUES (1, 'a@x.io', 'a', 0)")
      await conn.exec("INSERT INTO lcs_audit (id, item, user_id) VALUES (1, 'ok', 1)")
      const next = config({ renamed: true })
      const refused = await migrate(next, "plan").catch((e: unknown) => e)
      expect((refused as Error).message).toContain(
        "possible rename lcs_orders.user_id -> lcs_orders.buyer_id; pass --rename",
      )

      const flags = {
        "rename-table": ["lcs_audit=lcs_log"],
        rename: ["lcs_users.email=mail", "lcs_orders.user_id=buyer_id"],
      }
      const plan = await migrate(next, "plan", flags)
      expect(stepTypes(plan)).toEqual(["alter_table", "alter_table", "alter_table"])
      expect(plan.match(/sp_rename|\bRENAME\b/g)).toHaveLength(3)
      expect(quiet(stderr)).toBe("3 statements: 3 alter_table\n")
      expect(await conn.tables()).toContain("lcs_audit")
      expect(await target.scratchLeft(conn)).toBe(false)

      await migrate(next, "push", flags)
      for (const applied of [flags, {}]) {
        expect(await migrate(next, "plan", applied)).toBe("-- no changes\n")
      }
      const { driver } = conn
      expect(await driver.query("SELECT mail FROM lcs_users", [])).toEqual([{ mail: "a@x.io" }])
      expect(await driver.query("SELECT user_id FROM lcs_log", [])).toEqual([{ user_id: 1 }])
    })

    it("leaves live views alone when the schema declares only tables", async () => {
      await migrate(config(), "push")
      await conn.exec("CREATE VIEW hand_view AS SELECT 1 AS x")
      const { tables } = buildSchema(dialect)
      const tablesOnly = config({}, { schema: () => defineSchema({ tables }) })
      expect(await migrate(tablesOnly, "plan")).toBe("-- no changes\n")
      await migrate(tablesOnly, "push", { "allow-destructive": true })
      expect(await conn.views()).toEqual(expect.arrayContaining(["hand_view", "lcs_big_orders"]))
    })

    describe("objects that are not in the schema", () => {
      const handWritten = async (): Promise<void> => {
        await conn.exec("CREATE TABLE hand_table (id int)")
        await conn.exec("CREATE VIEW hand_view AS SELECT 1 AS x")
      }

      it("fails up without --allow-destructive, lists what would be dropped and changes nothing", async () => {
        await migrate(config(), "push")
        await handWritten()
        log.length = 0

        const error = await migrate(config({ scoreDefault: 3 }), "push").catch((e: unknown) => e)
        expect(error).toBeInstanceOf(CliError)
        const message = (error as Error).message
        expect(message).toContain("--allow-destructive")
        expect(message).toContain("table hand_table")
        expect(message).toContain("view hand_view")
        expect(message).not.toContain("lcs_")
        expect(await conn.tables()).toContain("hand_table")
        expect(log.some((s) => /\b(ALTER TABLE|DROP TABLE|DROP VIEW)\b/i.test(s))).toBe(false)
      })

      it("leaves excluded tables and views alone and warns about a foreign key to one", async () => {
        await migrate(config(), "push")
        await conn.exec("CREATE TABLE hand_table (id int NOT NULL PRIMARY KEY)")
        await conn.exec("CREATE VIEW hand_view AS SELECT 1 AS x")
        await conn.exec(
          "ALTER TABLE lcs_audit ADD CONSTRAINT hand_fk FOREIGN KEY (id) REFERENCES hand_table (id)",
        )
        const cfg = config({}, { migrate: { exclude: ["hand_*"] } })
        expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
        expect(quiet(stderr)).toBe(
          'warning: foreign key "hand_fk" on "lcs_audit" references the excluded table "hand_table"; it is not compared\n',
        )
        await migrate(cfg, "push")
        expect(await conn.tables()).toContain("hand_table")
        expect(await conn.views()).toContain("hand_view")

        const declared = config({}, { migrate: { exclude: ["lcs_*"] } })
        await expect(migrate(declared, "plan")).rejects.toThrow(
          'the schema declares the table "lcs_users", which the exclude pattern "lcs_*" leaves out',
        )
      })

      it("prints the full plan and warns on stderr for plan", async () => {
        await migrate(config(), "push")
        await handWritten()
        const plan = await migrate(config({ scoreDefault: 3 }), "plan")
        expect(stepTypes(plan)).toEqual(
          expect.arrayContaining(["drop_table", "drop_view", "alter_table"]),
        )
        expect(stderr).toContain("--allow-destructive")
        expect(stderr).toContain("table hand_table")
      })

      it("drops them with --allow-destructive and then reports no changes", async () => {
        const cfg = config()
        await migrate(cfg, "push")
        await handWritten()
        await migrate(cfg, "push", { "allow-destructive": true })
        expect(await conn.tables()).not.toContain("hand_table")
        expect(await conn.views()).not.toContain("hand_view")
        expect(await migrate(cfg, "plan")).toBe("-- no changes\n")
      })

      it("counts the rows of a dropped table and column, and applies nothing without --yes", async () => {
        await migrate(config(), "push")
        await conn.exec("CREATE TABLE hand_table (id int)")
        await conn.exec("INSERT INTO hand_table (id) VALUES (1), (2)")
        await conn.exec("ALTER TABLE lcs_users ADD legacy int NULL")
        await conn.exec(
          "INSERT INTO lcs_users (id, email, name, score, legacy) VALUES (1, 'a', 'a', 0, 7), (2, 'b', 'b', 0, NULL), (3, 'c', 'c', 0, NULL)",
        )
        await migrate(config(), "plan")
        expect(stderr).toContain("drop table hand_table: 2 rows\n")
        expect(stderr).toContain("drop column lcs_users.legacy: 3 rows, 1 not null\n")

        const refused = migrate(config(), "push", { "allow-destructive": true, yes: false })
        await expect(refused).rejects.toThrow("pass --yes to apply them without a terminal")
        expect(await conn.tables()).toContain("hand_table")
      })

      it("treats a changed constraint as a replacement, not a removal", async () => {
        await migrate(config(), "push")
        await expect(migrate(config({ checkMin: 2 }), "push")).resolves.toBeDefined()
        expect(stderr).toContain("applied")
      })

      it("lists a column and an index the schema no longer has", async () => {
        await migrate(config(), "push")
        await conn.exec(
          "ALTER TABLE lcs_users ADD legacy int NULL".replace(
            "ADD",
            dialect === "mysql" ? "ADD COLUMN" : "ADD",
          ),
        )
        await conn.exec("CREATE INDEX hand_idx ON lcs_users (score)")
        const error = await migrate(config(), "push").catch((e: unknown) => e)
        expect((error as Error).message).toContain("column lcs_users.legacy")
        expect((error as Error).message).toContain("index hand_idx")
      })
    })

    it("migrates a database that already has tables created outside sumak", async () => {
      await conn.exec(
        "CREATE TABLE lcs_users (id int NOT NULL PRIMARY KEY, email varchar(100) NOT NULL, name varchar(100) NOT NULL)",
      )
      const plan = await migrate(config(), "plan")
      expect(stepTypes(plan)).toEqual(
        expect.arrayContaining(["alter_table", "create_table", "create_view"]),
      )
      await migrate(config(), "push")
      expect(await migrate(config(), "plan")).toBe("-- no changes\n")
    })

    it("leaves nothing behind when reading the live schema fails", async () => {
      await migrate(config(), "push")
      const failing = config(
        { scoreDefault: 1 },
        {
          driver: () =>
            wrap(conn.driver, (sql) => {
              if (/CREATE\b.*\blcs_orders/i.test(sql) && /__sumak_t_/.test(sql)) {
                throw new Error("boom")
              }
            }),
        },
      )
      await expect(migrate(failing, "plan")).rejects.toThrow("boom")
      expect(await target.scratchLeft(conn)).toBe(false)
      expect(await migrate(config(), "plan")).toBe("-- no changes\n")
    })

    it("takes the migration lock by default", async () => {
      const cfg = config()
      await migrate(cfg, "push", { lock: true })
      await migrate(cfg, "push", { lock: true })
      expect(log.some((s) => /GET_LOCK|sp_getapplock/i.test(s))).toBe(true)
      expect(await target.scratchLeft(conn)).toBe(false)
    })
  })
}
