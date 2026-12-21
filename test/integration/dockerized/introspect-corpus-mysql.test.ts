import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import { mysql2Driver } from "../../../src/drivers/mysql2.ts"
import { generateSchemaCode, introspect } from "../../../src/introspect/index.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { planMigration } from "../../../src/migrate/runner.ts"
import { sumak } from "../../../src/sumak.ts"
import { loadGenerated } from "../../helpers/generated-module.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"
const DATABASE = "sumak_corpus"

const COMMON = [
  `CREATE TABLE types_all (
    id int AUTO_INCREMENT PRIMARY KEY,
    c_smallint smallint,
    c_int int,
    c_int_u int unsigned,
    c_bigint bigint,
    c_tinyint tinyint,
    c_tinyint_u tinyint unsigned,
    c_mediumint mediumint,
    c_year year,
    c_boolean boolean,
    c_float float,
    c_double double,
    c_decimal decimal,
    c_decimal_ps decimal(12, 3),
    c_text text,
    c_mediumtext mediumtext,
    c_varchar varchar(40),
    c_char char(8),
    c_uuid char(36),
    c_date date,
    c_time time,
    c_datetime datetime(6),
    c_datetime_plain datetime,
    c_json json,
    c_longblob longblob,
    c_blob blob,
    c_enum enum('new', 'it''s')
  )`,
  `CREATE TABLE big_ids (id bigint AUTO_INCREMENT PRIMARY KEY)`,
  `CREATE TABLE defaults_all (
    id int PRIMARY KEY,
    d_int int NOT NULL DEFAULT 5,
    d_neg int DEFAULT -5,
    d_dec decimal(10, 2) DEFAULT 1.50,
    d_bool boolean DEFAULT 1,
    d_str varchar(20) DEFAULT 'plain',
    d_quoted varchar(20) DEFAULT 'it''s',
    d_word varchar(40) DEFAULT 'uuid()',
    d_enum enum('a', 'b') NOT NULL DEFAULT 'b',
    d_date date DEFAULT '2020-01-01',
    d_now datetime(6) DEFAULT CURRENT_TIMESTAMP(6),
    d_now_plain datetime DEFAULT CURRENT_TIMESTAMP,
    d_expr varchar(40) DEFAULT (lower('X')),
    d_text text DEFAULT ('body'),
    g_stored int GENERATED ALWAYS AS (d_int * 2) STORED,
    g_virtual varchar(60) GENERATED ALWAYS AS (concat(d_str, '-x')) VIRTUAL
  )`,
  `CREATE TABLE parents (
    id int PRIMARY KEY,
    code varchar(20) NOT NULL UNIQUE,
    slug varchar(20),
    a int NOT NULL,
    b int NOT NULL,
    CONSTRAINT parents_slug_key UNIQUE (slug),
    CONSTRAINT parents_pair UNIQUE (a, b)
  )`,
  `CREATE TABLE children (
    a int NOT NULL,
    b int NOT NULL,
    n int DEFAULT 0,
    state varchar(10) NOT NULL,
    email varchar(100),
    r_none int,
    r_restrict int,
    r_cascade int,
    r_null int,
    PRIMARY KEY (a, b),
    CONSTRAINT children_n CHECK (n >= 0 AND state <> 'it''s'),
    CONSTRAINT my_fk FOREIGN KEY (r_none) REFERENCES parents (id),
    CONSTRAINT children_r_restrict_fkey FOREIGN KEY (r_restrict) REFERENCES parents (id)
      ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT children_r_cascade_fkey FOREIGN KEY (r_cascade) REFERENCES parents (id)
      ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT children_r_null_fkey FOREIGN KEY (r_null) REFERENCES parents (id)
      ON DELETE SET NULL ON UPDATE SET NULL,
    CONSTRAINT children_pair FOREIGN KEY (a, b) REFERENCES parents (a, b) ON DELETE CASCADE
  )`,
  "CREATE INDEX ix_plain ON children (n)",
  "CREATE UNIQUE INDEX ix_unique ON children (n, email)",
  "CREATE INDEX ix_desc ON children (n DESC, email)",
  "CREATE INDEX ix_prefix ON children (email(10))",
]
const EXPRESSION_INDEX = "CREATE INDEX ix_expression ON children ((lower(email)), n)"

let pool: any
let mariadb = false
let code = ""
const warnings: string[] = []

const reset = async (): Promise<void> => {
  await pool.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
  await pool.query(`CREATE DATABASE ${DATABASE}`)
  await pool.query(`USE ${DATABASE}`)
}

const dialect = () =>
  mariadb ? mysqlDialect({ version: "10.11", flavor: "mariadb" }) : mysqlDialect()

const plan = async (schema: any) => {
  const db = sumak({ dialect: dialect(), driver: mysql2Driver(pool), schema })
  const live = await readLiveSchema(db, schema)
  return { live, plan: planMigration(db, live.before, schema, { allowDestructive: true }) }
}

beforeAll(async () => {
  if (!enabled) return
  const mysql2 = (await import("mysql2/promise" as string)) as { createPool: (cfg: unknown) => any }
  pool = mysql2.createPool({
    host: "127.0.0.1",
    port: Number(env?.SUMAK_UPSERT_PORT ?? env?.LIVE_MYSQL_PORT ?? 3307),
    user: "root",
    password: "sumak",
    allowPublicKeyRetrieval: true,
    connectionLimit: 1,
  })
  const [[row]] = await pool.query("SELECT VERSION() AS v")
  mariadb = /mariadb/i.test(row.v)
  await reset()
  for (const statement of COMMON) await pool.query(statement)
  if (!mariadb) await pool.query(EXPRESSION_INDEX)
  const live = await introspect(mysql2Driver(pool), "mysql")
  expect(live.warnings).toBeUndefined()
  code = generateSchemaCode(live, { onWarning: (w) => warnings.push(w) })
})

afterAll(async () => {
  if (!enabled) return
  await pool?.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
  await pool?.end()
})

describe.skipIf(!enabled)("MySQL and MariaDB round trip", () => {
  it("plans no step for the database the file was read from", async () => {
    const { schema } = await loadGenerated(code)
    const { live, plan: found } = await plan(schema)
    expect(found.steps.map((s) => s.sql)).toEqual([])
    expect(live.removals).toEqual([])
    expect(live.warnings).toEqual([])
  })

  it("declares every piece and names every customType", () => {
    expect(code).not.toContain("TODO")
    expect(code).toContain("cVarchar: varchar(40),")
    expect(code).toContain("cDecimalPs: decimal(12, 3),")
    expect(code).toContain("cJson: json(),")
    expect(code).toContain("dQuoted: varchar(20).defaultTo(sql`'it''s'`),")
    expect(code).toContain('dWord: varchar(40).defaultTo("uuid()"),')
    expect(code).toContain('.onDelete("CASCADE").onUpdate("CASCADE")')
    expect(code).toContain('columns: [{ column: "n", direction: "desc" }, "email"]')
    expect(code).toContain('columns: [{ column: "email", prefix: 10 }]')
    expect(warnings.map((w) => w.replace(/, which.*/, ""))).toEqual([
      'column "defaults_all.d_now_plain" has the type datetime',
      'column "types_all.c_int_u" has the type int unsigned',
      'column "types_all.c_float" has the type float',
      'column "types_all.c_mediumtext" has the type mediumtext',
      'column "types_all.c_datetime_plain" has the type datetime',
      'column "types_all.c_blob" has the type blob',
    ])
  })

  it("rebuilds the same database, which reads back as the same bytes", async () => {
    const { schema } = await loadGenerated(code)
    await reset()
    for (const step of (await plan(schema)).plan.steps) await pool.query(step.sql)
    expect(generateSchemaCode(await introspect(mysql2Driver(pool), "mysql"))).toBe(code)
  })
})
