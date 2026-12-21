import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { generateSchemaCode, introspect } from "../../../src/introspect/index.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { planMigration } from "../../../src/migrate/runner.ts"
import { sumak } from "../../../src/sumak.ts"
import { loadGenerated } from "../../helpers/generated-module.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_corpus"

const CORPUS = [
  `CREATE TABLE types_all (
    id int IDENTITY(1,1) PRIMARY KEY,
    c_smallint smallint,
    c_tinyint tinyint,
    c_int int,
    c_bigint bigint,
    c_real real,
    c_float float,
    c_numeric numeric(18, 0),
    c_numeric_ps numeric(12, 3),
    c_decimal decimal(10, 2),
    c_money money,
    c_bit bit,
    c_nvarchar nvarchar(40),
    c_nvarchar_max nvarchar(max),
    c_varchar varchar(40),
    c_varchar_max varchar(max),
    c_nchar nchar(8),
    c_char char(8),
    c_date date,
    c_time time,
    c_time_p time(3),
    c_datetime datetime,
    c_datetime_two datetime2,
    c_datetime_three datetime2(3),
    c_offset datetimeoffset,
    c_uuid uniqueidentifier,
    c_varbinary_max varbinary(max),
    c_varbinary varbinary(16)
  )`,
  "CREATE TABLE big_ids (id bigint IDENTITY(1,1) PRIMARY KEY)",
  "CREATE TABLE step_ids (id int IDENTITY(100,5) PRIMARY KEY)",
  `CREATE TABLE defaults_all (
    id int PRIMARY KEY,
    d_int int NOT NULL DEFAULT 5,
    d_neg int DEFAULT -5,
    d_num numeric(10, 2) DEFAULT 1.50,
    d_bit bit DEFAULT 1,
    d_str nvarchar(20) DEFAULT 'plain',
    d_national nvarchar(20) DEFAULT N'it''s',
    d_date date DEFAULT '2020-01-01',
    d_now datetime2 DEFAULT sysutcdatetime(),
    d_uuid uniqueidentifier DEFAULT newid(),
    d_expr nvarchar(40) DEFAULT (lower('X') + 'y'),
    g_stored AS (d_int * 2) PERSISTED,
    g_required AS (d_int + 1) PERSISTED NOT NULL,
    g_virtual AS (d_int * 3)
  )`,
  `CREATE TABLE parents (
    id int PRIMARY KEY,
    code nvarchar(20) NOT NULL CONSTRAINT parents_code_key UNIQUE,
    slug nvarchar(20) NOT NULL CONSTRAINT my_slug UNIQUE,
    a int NOT NULL,
    b int NOT NULL,
    CONSTRAINT parents_pair UNIQUE (a, b)
  )`,
  "CREATE TABLE parents_two (id int PRIMARY KEY)",
  "CREATE TABLE parents_three (id int PRIMARY KEY)",
  `CREATE TABLE children (
    a int NOT NULL,
    b int NOT NULL,
    n int DEFAULT 0,
    state nvarchar(10) NOT NULL,
    email nvarchar(100),
    r_none int CONSTRAINT my_fk REFERENCES parents (id),
    r_cascade int CONSTRAINT children_r_cascade_fkey REFERENCES parents (id)
      ON DELETE CASCADE ON UPDATE CASCADE,
    r_null int CONSTRAINT children_r_null_fkey REFERENCES parents_two (id)
      ON DELETE SET NULL ON UPDATE SET NULL,
    r_default int DEFAULT 1 CONSTRAINT children_r_default_fkey REFERENCES parents_three (id)
      ON DELETE SET DEFAULT ON UPDATE SET DEFAULT,
    CONSTRAINT children_pk PRIMARY KEY (a, b),
    CONSTRAINT children_pair FOREIGN KEY (a, b) REFERENCES parents (a, b),
    CONSTRAINT children_n CHECK (n >= 0 AND state <> 'x')
  )`,
  "CREATE INDEX ix_plain ON children (n)",
  "CREATE UNIQUE INDEX ix_unique ON children (n, email)",
  "CREATE INDEX ix_desc ON children (n DESC, email)",
  "CREATE INDEX ix_include ON children (n) INCLUDE (email, state)",
]

const config = {
  server: "127.0.0.1",
  port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
  user: "SA",
  password: "SumakTest1!",
  options: { trustServerCertificate: true, encrypt: false },
}

let client: { ConnectionPool: new (cfg: unknown) => any }
let pool: any
let code = ""
const warnings: string[] = []

const onMaster = async (...statements: string[]): Promise<void> => {
  const master = new client.ConnectionPool({ ...config, database: "master" })
  await master.connect()
  for (const statement of statements) await master.request().query(statement)
  await master.close()
}

const DROP = `IF DB_ID('${DATABASE}') IS NOT NULL BEGIN ALTER DATABASE ${DATABASE} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DATABASE} END`

const reset = async (): Promise<void> => {
  await pool?.close()
  await onMaster(DROP, `CREATE DATABASE ${DATABASE}`)
  pool = new client.ConnectionPool({ ...config, database: DATABASE, pool: { max: 1 } })
  await pool.connect()
}

const plan = async (schema: any) => {
  const db = sumak({ dialect: mssqlDialect(), driver: mssqlDriver(pool), schema })
  const live = await readLiveSchema(db, schema)
  return { live, plan: planMigration(db, live.before, schema, { allowDestructive: true }) }
}

beforeAll(async () => {
  if (!enabled) return
  const imported = (await import("mssql" as string)) as any
  client = imported.ConnectionPool === undefined ? imported.default : imported
  await reset()
  for (const statement of CORPUS) await pool.request().query(statement)
  const live = await introspect(mssqlDriver(pool), "mssql")
  expect(live.warnings).toBeUndefined()
  code = generateSchemaCode(live, { onWarning: (w) => warnings.push(w) })
})

afterAll(async () => {
  if (!enabled) return
  await pool?.close()
  await onMaster(DROP)
})

describe.skipIf(!enabled)("SQL Server round trip", () => {
  it("plans no step for the database the file was read from", async () => {
    const { schema } = await loadGenerated(code)
    const { live, plan: found } = await plan(schema)
    expect(found.steps.map((s) => s.sql)).toEqual([])
    expect(live.removals).toEqual([])
    expect(live.warnings).toEqual([])
  })

  it("declares every piece and names every customType", () => {
    expect(code).not.toContain("TODO")
    expect(code).toContain("cNvarchar: nvarchar(40),")
    expect(code).toContain("cNumericPs: numeric(12, 3),")
    expect(code).toContain(
      "id: integer().generatedAlwaysAsIdentity({ startWith: 100, incrementBy: 5 })",
    )
    expect(code).toContain("{ stored: true }")
    expect(code).toContain('include: ["email", "state"],')
    expect(code).toContain('.onDelete("SET DEFAULT").onUpdate("SET DEFAULT")')
    expect(code).toContain('columns: [{ column: "n", direction: "desc" }, "email"]')
    expect(warnings.map((w) => w.replace(/, which.*/, ""))).toEqual([
      'column "types_all.c_tinyint" has the type tinyint',
      'column "types_all.c_decimal" has the type decimal(10,2)',
      'column "types_all.c_varchar" has the type varchar(40)',
      'column "types_all.c_varchar_max" has the type varchar(max)',
      'column "types_all.c_char" has the type char(8)',
      'column "types_all.c_time_p" has the type time(3)',
      'column "types_all.c_datetime" has the type datetime',
      'column "types_all.c_varbinary" has the type varbinary(16)',
    ])
  })

  it("rebuilds the same database, which reads back as the same bytes", async () => {
    const { schema } = await loadGenerated(code)
    await reset()
    for (const step of (await plan(schema)).plan.steps) await pool.request().query(step.sql)
    expect(generateSchemaCode(await introspect(mssqlDriver(pool), "mssql"))).toBe(code)
  })
})
