import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { lintPlan } from "../../src/migrate/lint.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { bigint, integer, text, timestamp, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { IndexDef, TableConstraints, TableOptions } from "../../src/schema/table.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const dialects = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: () => sqliteDialect({ version: "3.45.0" }),
  mssql: () => mssqlDialect(),
} as const
type Name = keyof typeof dialects

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Columns = Record<string, any>

interface Change {
  before?: Columns
  after?: Columns
  constraints?: TableConstraints
  indexes?: IndexDef[]
  indexesBefore?: IndexDef[]
}

const accounts = { id: integer().primaryKey() }
const base = { id: integer().primaryKey(), email: varchar(255), account_id: integer() }

const table = (columns: Columns, options: TableOptions) =>
  defineTable("users", columns, options as never)

const run = (dialect: Name, change: Change, options: MigrationOptions = {}) => {
  const db = sumak({ dialect: dialects[dialect](), schema: defineSchema({ tables: {} }) })
  const plan = planMigration(
    db,
    {
      accounts,
      users: table(change.before ?? base, { indexes: change.indexesBefore ?? [] }),
    },
    {
      accounts,
      users: table(change.after ?? base, {
        ...(change.constraints === undefined ? {} : { constraints: change.constraints }),
        indexes: change.indexes ?? [],
      }),
    },
    { allowDestructive: true, ...options },
  )
  return { plan, findings: lintPlan(plan, { dialect: db.dialect }) }
}

const codes = (dialect: Name, change: Change, options?: MigrationOptions): string[] =>
  run(dialect, change, options).findings.map((f) => f.code)

const notNull: Change = { after: { ...base, email: varchar(255).notNull() } }
const index: IndexDef = { name: "users_email_idx", columns: ["email"] }
const check: Change = { constraints: { checks: [{ name: "users_id_min", expression: "id > 0" }] } }
const foreignKey: Change = {
  after: { ...base, account_id: integer().references("accounts", "id") },
}

describe("lintPlan", () => {
  it("describes one finding completely", () => {
    const { plan, findings } = run("pg", notNull)
    expect(findings).toEqual([
      {
        code: "set-not-null",
        severity: "warning",
        step: 0,
        table: "users",
        column: "email",
        message:
          "making users.email NOT NULL reads every row while the table is locked, and fails on a NULL",
        safe: "fill the NULLs first; safe: true proves it with a NOT VALID check that is validated while writes go on",
      },
    ])
    expect(plan.steps[0]!.sql).toBe('ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL')
  })

  it("takes the name of a dialect as well as a dialect", () => {
    const { plan, findings } = run("pg", notNull)
    expect(lintPlan(plan, { dialect: "pg" })).toEqual(findings)
  })

  const cases: [string, Change, Record<Name, string[]>][] = [
    [
      "NOT NULL",
      notNull,
      {
        pg: ["set-not-null"],
        mysql: ["set-not-null"],
        sqlite: ["table-rewrite", "set-not-null"],
        mssql: ["set-not-null"],
      },
    ],
    [
      "a smaller type",
      { after: { ...base, email: varchar(50) } },
      {
        pg: ["narrow-type", "table-rewrite"],
        mysql: ["narrow-type", "table-rewrite"],
        sqlite: ["table-rewrite", "narrow-type"],
        mssql: ["narrow-type", "table-rewrite"],
      },
    ],
    [
      "another type",
      { after: { ...base, account_id: bigint() } },
      {
        pg: ["table-rewrite"],
        mysql: ["table-rewrite"],
        sqlite: ["table-rewrite"],
        mssql: ["table-rewrite"],
      },
    ],
    [
      "an index",
      { indexes: [index] },
      { pg: ["index-not-concurrent"], mysql: [], sqlite: [], mssql: [] },
    ],
    [
      "a unique index",
      { indexes: [{ ...index, unique: true }] },
      {
        pg: ["index-not-concurrent", "add-unique"],
        mysql: ["add-unique"],
        sqlite: ["add-unique"],
        mssql: ["add-unique"],
      },
    ],
    [
      "a dropped index",
      { indexesBefore: [index] },
      { pg: ["drop-index"], mysql: ["drop-index"], sqlite: ["drop-index"], mssql: ["drop-index"] },
    ],
    [
      "a unique constraint",
      { after: { ...base, email: varchar(255).unique() } },
      {
        pg: ["add-unique"],
        mysql: ["add-unique"],
        sqlite: ["table-rewrite", "add-unique"],
        mssql: ["add-unique"],
      },
    ],
    [
      "a foreign key",
      foreignKey,
      { pg: ["fk-not-valid"], mysql: ["table-rewrite"], sqlite: ["table-rewrite"], mssql: [] },
    ],
    [
      "a check",
      check,
      { pg: ["check-not-valid"], mysql: [], sqlite: ["table-rewrite"], mssql: [] },
    ],
    [
      "a nullable column",
      { after: { ...base, note: text() } },
      { pg: [], mysql: [], sqlite: [], mssql: [] },
    ],
  ]
  it.each(
    cases.flatMap(([what, change, expected]) =>
      (Object.keys(expected) as Name[]).map((d) => [what, d, change, expected[d]] as const),
    ),
  )("%s on %s", (_, dialect, change, expected) => {
    expect(codes(dialect, change)).toEqual(expected)
  })

  it("has no table-rewrite for a varchar that takes more on PostgreSQL", () => {
    expect(codes("pg", { after: { ...base, email: varchar(300) } })).toEqual([])
    expect(codes("pg", { after: { ...base, email: text() } })).toEqual([])
    expect(codes("mysql", { after: { ...base, email: varchar(300) } })).toEqual(["table-rewrite"])
  })

  it("tells a default that is computed for each row from one that is not", () => {
    const added = (at: unknown) => codes("pg", { after: { ...base, at } })
    expect(added(timestamp().defaultTo(sql`clock_timestamp()`))).toEqual(["table-rewrite"])
    expect(added(timestamp().defaultTo(sql`now()`))).toEqual([])
    expect(added(timestamp().defaultTo(sql`CURRENT_TIMESTAMP`))).toEqual([])
  })

  it("says nothing about a column the plan adds and fills itself", () => {
    expect(
      codes(
        "pg",
        { after: { ...base, note: text().notNull() } },
        { backfill: { "users.note": sql`'x'` } },
      ),
    ).toEqual([])
  })

  it("drop-index is info, everything else a warning", () => {
    const { findings } = run("pg", {
      indexesBefore: [index],
      indexes: [{ ...index, columns: ["account_id"] }],
    })
    expect(findings.map((f) => [f.code, f.severity])).toEqual([
      ["drop-index", "info"],
      ["index-not-concurrent", "warning"],
    ])
  })

  it("points each finding at its step", () => {
    const { plan, findings } = run("pg", {
      after: { ...base, email: varchar(255).notNull(), account_id: integer().unique() },
      indexes: [index],
    })
    const stepOf = (code: string) => plan.steps[findings.find((f) => f.code === code)!.step]!.sql
    expect(stepOf("set-not-null")).toContain("SET NOT NULL")
    expect(stepOf("add-unique")).toContain('"users_account_id_key"')
    expect(stepOf("index-not-concurrent")).toContain("CREATE INDEX")
  })

  it("has nothing left to say about the safe form of a plan", () => {
    const options = { safe: true, concurrentIndexes: true }
    for (const change of [notNull, foreignKey, check, { indexes: [index] }]) {
      expect(codes("pg", change, options)).toEqual([])
    }
  })

  it("has no finding for a table the plan creates or drops", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    const tables = {
      accounts,
      users: table(
        {
          id: integer().primaryKey(),
          email: varchar(50).notNull().unique(),
          account_id: integer().references("accounts", "id"),
        },
        { constraints: check.constraints!, indexes: [{ ...index, unique: true }] },
      ),
    }
    const create = planMigration(db, {}, tables)
    expect(create.steps.length).toBeGreaterThan(1)
    expect(lintPlan(create, { dialect: "pg" })).toEqual([])
    const drop = planMigration(db, tables, {}, { allowDestructive: true })
    expect(lintPlan(drop, { dialect: "pg" })).toEqual([])
  })
})

describe("rename-candidate", () => {
  const { email: _email, ...without } = base

  it("names the one column a dropped one could have become", () => {
    const { plan, findings } = run("pg", { after: { ...without, mail: varchar(255) } })
    expect(findings).toEqual([
      {
        code: "rename-candidate",
        severity: "warning",
        step: plan.steps.findIndex((s) => s.sql.includes("DROP COLUMN")),
        table: "users",
        column: "email",
        message: "possible rename users.email -> users.mail; the plan drops the values",
        safe: 'renames: { columns: { "users.email": "mail" } } keeps them',
      },
    ])
  })

  it("lists the columns when more than one pair is possible", () => {
    const { findings } = run("pg", {
      before: { id: integer().primaryKey(), a: text(), b: text() },
      after: { id: integer().primaryKey(), c: text(), d: text() },
    })
    expect(findings.map((f) => [f.code, f.message])).toEqual([
      ["rename-candidate", "ambiguous rename in users: dropped a, b; added c, d"],
    ])
  })

  it("is silent for another type, a declared rename and a plain drop", () => {
    expect(codes("pg", { after: { ...without, mail: integer() } })).toEqual([])
    expect(codes("pg", { after: without })).toEqual([])
    expect(
      codes(
        "pg",
        { after: { ...without, mail: varchar(255) } },
        { renames: { columns: { "users.email": "mail" } } },
      ),
    ).toEqual([])
  })

  it.each(["mysql", "sqlite", "mssql"] as const)("is found on %s too", (dialect) => {
    expect(codes(dialect, { after: { ...without, mail: varchar(255) } })).toContain(
      "rename-candidate",
    )
  })
})
