import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { generateSchemaCode } from "../../../src/introspect/generate.ts"
import { introspectMssql } from "../../../src/introspect/mssql.ts"
import { introspectMysql } from "../../../src/introspect/mysql.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import { varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

describe.runIf(enabled).each(enginesOf("mysql", "mariadb", "mssql"))(
  "a column collation on %s",
  (name) => {
    let engine: LiveEngine
    const mssql = name === "mssql"
    const binary = mssql ? "Latin1_General_BIN2" : "utf8mb4_bin"
    const other = mssql ? "Latin1_General_CS_AS" : "utf8mb4_unicode_ci"

    beforeAll(async () => {
      engine = await openEngine(name, "sumak_collation")
    })
    afterAll(() => engine?.close())
    beforeEach(async () => {
      await engine.admin("DROP TABLE IF EXISTS t")
    })

    const read = async (a: ReturnType<typeof varchar>) => {
      const schema = defineSchema({ tables: { t: { a } } })
      const db = sumak({ dialect: engine.dialect, driver: engine.driver, schema })
      const live = await readLiveSchema(db, schema)
      return { db, schema, live, plan: planMigration(db, live.before, schema) }
    }
    const push = async (a: ReturnType<typeof varchar>): Promise<void> => {
      const { db, schema, live } = await read(a)
      await applyMigration(db, live.before, schema)
    }
    const collation = async (): Promise<unknown> =>
      (
        await engine.admin(
          mssql
            ? "SELECT collation_name AS c FROM sys.columns WHERE object_id = OBJECT_ID('t')"
            : "SELECT collation_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 't'",
        )
      )[0]!.c

    it("is created, compares by it and gives no plan again", async () => {
      await push(varchar(20).collate(binary))
      expect(await collation()).toBe(binary)
      await engine.admin("INSERT INTO t VALUES ('x')")
      expect(await engine.admin("SELECT a FROM t WHERE a = 'X'")).toEqual([])
      const { live, plan } = await read(varchar(20).collate(binary))
      expect(plan.steps).toEqual([])
      expect(live.warnings).toEqual([])
    })

    it("is changed in place", async () => {
      await engine.admin("CREATE TABLE t (a varchar(20))")
      await push(varchar(20).collate(binary))
      expect(await collation()).toBe(binary)
      await push(varchar(20).collate(other))
      expect(await collation()).toBe(other)
      expect((await read(varchar(20).collate(other))).plan.steps).toEqual([])
    })

    it("stays when the schema does not say it, also through a new type and NOT NULL", async () => {
      await engine.admin(
        `CREATE TABLE t (a ${mssql ? "nvarchar" : "varchar"}(20) COLLATE ${binary})`,
      )
      const { live, plan } = await read(varchar(20))
      expect(plan.steps).toEqual([])
      expect(live.warnings).toHaveLength(1)
      expect(live.warnings[0]).toContain(`t.a has the collation ${binary}`)
      await push(varchar(40))
      expect(await collation()).toBe(binary)
      await push(varchar(40).notNull())
      expect(await collation()).toBe(binary)
    })

    it("is read by introspection", async () => {
      await engine.admin(
        `CREATE TABLE t (a ${mssql ? "nvarchar" : "varchar"}(20) COLLATE ${binary} NULL)`,
      )
      const code = generateSchemaCode(
        await (mssql ? introspectMssql : introspectMysql)(engine.driver),
      )
      expect(code).toContain(`varchar(20).collate("${binary}")`)
    })
  },
)

describe.runIf(enabled).each(enginesOf("mysql", "mariadb"))("a table collation on %s", (name) => {
  let engine: LiveEngine

  beforeAll(async () => {
    engine = await openEngine(name, "sumak_collation_table")
  })
  afterAll(() => engine?.close())

  it("is the default of its columns, and gives no warning and no step", async () => {
    await engine.admin("DROP TABLE IF EXISTS t")
    await engine.admin(
      "CREATE TABLE t (a varchar(20)) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
    )
    const schema = defineSchema({ tables: { t: { a: varchar(20) } } })
    const db = sumak({ dialect: engine.dialect, driver: engine.driver, schema })
    const live = await readLiveSchema(db, schema)
    expect(live.warnings).toEqual([])
    expect(planMigration(db, live.before, schema).steps).toEqual([])
    const code = generateSchemaCode(await introspectMysql(engine.driver))
    expect(code).not.toContain("collate")
  })
})
