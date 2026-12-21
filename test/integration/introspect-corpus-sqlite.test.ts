import { createRequire } from "node:module"

import { beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { generateSchemaCode, introspect } from "../../src/introspect/index.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { sumak } from "../../src/sumak.ts"
import { loadGenerated } from "../helpers/generated-module.ts"

const Database = createRequire(import.meta.url)("better-sqlite3") as new (
  path: string,
) => BetterSqlite3Database & { exec(sql: string): void }

const CORPUS = `
CREATE TABLE types_all (
  id INTEGER PRIMARY KEY,
  c_smallint smallint,
  c_integer INTEGER,
  c_bigint bigint,
  c_text TEXT,
  c_varchar varchar,
  c_varchar_n VARCHAR (40),
  c_char char,
  c_char_n char(8),
  c_boolean boolean,
  c_timestamp timestamp,
  c_timestamptz timestamptz,
  c_date date,
  c_time time,
  c_numeric numeric,
  c_numeric_ps NUMERIC(10, 2),
  c_real real,
  c_double double precision,
  c_blob BLOB,
  c_int INT,
  c_datetime DATETIME
);
CREATE TABLE defaults_all (
  id integer PRIMARY KEY NOT NULL,
  d_int integer NOT NULL DEFAULT 5,
  d_neg integer DEFAULT -5,
  d_num numeric(10, 2) DEFAULT 1.50,
  d_bool boolean DEFAULT 1,
  d_true boolean DEFAULT TRUE,
  d_text text DEFAULT 'a''b',
  d_null text DEFAULT NULL,
  d_null_low text DEFAULT null,
  d_now timestamp DEFAULT CURRENT_TIMESTAMP,
  d_expr text DEFAULT (datetime('now')),
  d_blob blob DEFAULT x'00ff',
  g_stored integer GENERATED ALWAYS AS (d_int * 2) STORED,
  g_virtual text AS (upper(d_text))
);
CREATE TABLE parents (
  id integer PRIMARY KEY,
  code text NOT NULL UNIQUE,
  slug text CONSTRAINT my_slug UNIQUE,
  a integer NOT NULL,
  b integer NOT NULL,
  CONSTRAINT "parents pair" UNIQUE (a, b)
);
CREATE TABLE children (
  a integer NOT NULL,
  b integer NOT NULL,
  n integer DEFAULT 0 CHECK (n >= 0),
  state text NOT NULL CONSTRAINT children_state_check CHECK (state IN ('new', 'old')),
  r_none integer REFERENCES parents,
  r_restrict integer REFERENCES parents (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  r_cascade integer REFERENCES parents (id) ON DELETE CASCADE ON UPDATE CASCADE,
  r_null integer REFERENCES parents (id) ON DELETE SET NULL ON UPDATE SET NULL,
  r_default integer DEFAULT 1 REFERENCES parents (id) ON DELETE SET DEFAULT ON UPDATE SET DEFAULT,
  r_named integer CONSTRAINT my_fk REFERENCES parents (id),
  email text,
  CONSTRAINT children_pk PRIMARY KEY (a, b),
  CONSTRAINT children_pair FOREIGN KEY (a, b) REFERENCES parents (a, b) ON DELETE CASCADE,
  CHECK (a + b > 0)
);
CREATE INDEX ix_plain ON children(n);
CREATE UNIQUE INDEX ix_unique ON children (n, email);
CREATE INDEX ix_desc ON children (n desc, email collate nocase, "state" ASC);
CREATE INDEX ix_partial ON children (n) WHERE n > 10 AND state = 'New';
CREATE INDEX ix_expression ON children (lower(email), (n + 1) DESC);
CREATE TABLE plain_key (code text PRIMARY KEY, n int) WITHOUT ROWID;
CREATE TABLE strict_all (
  id INTEGER PRIMARY KEY, i INTEGER, r REAL, t TEXT, b BLOB, n INT, x ANY
) STRICT;
`

let raw: BetterSqlite3Database & { exec(sql: string): void }
let code = ""
const generatorWarnings: string[] = []

const read = () => introspect(betterSqlite3Driver(raw), "sqlite")

const plan = async (schema: any) => {
  const db = sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })
  const live = await readLiveSchema(db, schema)
  return { live, plan: planMigration(db, live.before, schema, { allowDestructive: true }) }
}

beforeEach(async () => {
  raw = new Database(":memory:")
  raw.exec(CORPUS)
  generatorWarnings.length = 0
  code = generateSchemaCode(await read(), { onWarning: (w) => generatorWarnings.push(w) })
})

describe("SQLite round trip", () => {
  it("plans no step for the database the file was read from", async () => {
    const { schema } = await loadGenerated(code)
    const { live, plan: found } = await plan(schema)
    expect(live.removals).toEqual([])
    expect(live.warnings).toEqual([])
    expect(found.steps.map((s) => s.sql)).toEqual([])
  })

  it("rebuilds the same database, which reads back as the same bytes", async () => {
    const { schema } = await loadGenerated(code)
    raw = new Database(":memory:")
    for (const step of (await plan(schema)).plan.steps) raw.exec(step.sql)
    expect(generateSchemaCode(await read())).toBe(code)
  })

  it("declares every piece and leaves nothing to do by hand", () => {
    expect(code).not.toContain("TODO")
    expect(code).toContain("cVarcharN: varchar(40),")
    expect(code).toContain("cNumericPs: numeric(10, 2),")
    expect(code).toContain(".generatedAlwaysAs(sql`d_int * 2`, { stored: true })")
    expect(code).toContain(".generatedAlwaysAs(sql`upper(d_text)`, { stored: false })")
    expect(code).toContain("dExpr: text().defaultTo(sql`(datetime('now'))`),")
    expect(code).toContain('rNone: integer().references("parents", "id"),')
    expect(code).toContain('{ name: "my_slug", columns: ["slug"] }')
    expect(code).toContain('{ name: "parents pair", columns: ["a", "b"] }')
    expect(code).toContain(
      'columns: [{ column: "n", direction: "desc" }, { column: "email", collate: "nocase" }, "state"]',
    )
    expect(code).toContain(
      'columns: [{ expression: sql`lower(email)` }, { expression: sql`n + 1`, direction: "desc" }]',
    )
    expect(code).toContain("where: \"n > 10 AND state = 'New'\",")
  })

  it("reports every customType with its column", () => {
    expect(generatorWarnings.map((w) => w.replace(/, which.*/, ""))).toEqual([
      'column "plain_key.n" has the type int',
      'column "strict_all.n" has the type int',
      'column "strict_all.x" has the type any',
      'column "types_all.c_int" has the type int',
      'column "types_all.c_datetime" has the type datetime',
    ])
  })
})
