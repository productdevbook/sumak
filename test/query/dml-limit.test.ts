import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidNodeError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { scalar } from "../../src/query/expression.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    jobs: {
      job_id: integer().primaryKey(),
      pri: integer().notNull(),
      state: text().notNull(),
      org_id: integer().notNull().defaultTo(1),
    },
    parts: defineTable(
      "parts",
      { a: integer().notNull(), b: integer().notNull(), n: integer() },
      { constraints: { primaryKey: ["a", "b"] } },
    ),
    bare: { n: integer() },
  },
})
const pg = sumak({ dialect: pgDialect(), schema })
const mssql = sumak({ dialect: mssqlDialect(), schema })
const tenant = () => multiTenant({ tables: ["jobs"], column: "org_id", tenantId: 7 })

describe("UPDATE and DELETE with a limit on PostgreSQL", () => {
  it("locks the first rows in a CTE and writes them by primary key", () => {
    const q = pg
      .deleteFrom("jobs")
      .where(({ jobs }) => jobs.state.eq("done"))
      .orderBy("pri")
      .limit(2)
      .returning("job_id")
      .toSQL()
    expect(q.sql).toBe(
      'WITH "sumak_rows" AS MATERIALIZED (SELECT "job_id" FROM "jobs" WHERE ("state" = $1) ORDER BY "pri" ASC LIMIT $2 FOR UPDATE) DELETE FROM "jobs" WHERE ("job_id") IN (SELECT "job_id" FROM "sumak_rows") RETURNING "job_id"',
    )
    expect(q.params).toEqual(["done", 2])
  })

  it("keeps the statement's CTE in front and numbers the parameters in order", () => {
    const q = pg
      .update("jobs")
      .with(
        "ready",
        pg
          .selectFrom("bare")
          .select("n")
          .where(({ bare }) => bare.n.gt(3)),
      )
      .set(({ jobs }) => ({ state: "run", pri: jobs.pri.add(1) }))
      .where(({ jobs }) => jobs.state.eq("new"))
      .orderBy(({ jobs }) => jobs.pri)
      .limit(1)
      .toSQL()
    expect(q.sql).toBe(
      'WITH "ready" AS (SELECT "n" FROM "bare" WHERE ("n" > $1)), "sumak_rows" AS MATERIALIZED (SELECT "job_id" FROM "jobs" WHERE ("state" = $2) ORDER BY "pri" ASC LIMIT $3 FOR UPDATE) UPDATE "jobs" SET "state" = $4, "pri" = ("pri" + $5) WHERE ("job_id") IN (SELECT "job_id" FROM "sumak_rows")',
    )
    expect(q.params).toEqual([3, "new", 1, "run", 1])
  })

  it("matches a composite primary key", () => {
    const q = pg.update("parts").set({ n: 1 }).allRows().orderBy("n").limit(3).toSQL()
    expect(q.sql).toBe(
      'WITH "sumak_rows" AS MATERIALIZED (SELECT "a", "b" FROM "parts" ORDER BY "n" ASC LIMIT $1 FOR UPDATE) UPDATE "parts" SET "n" = $2 WHERE ("a", "b") IN (SELECT "a", "b" FROM "sumak_rows")',
    )
  })

  it("scopes the limited rows to the tenant", () => {
    const q = sumak({ dialect: pgDialect(), schema, plugins: [tenant()] })
      .deleteFrom("jobs")
      .where(({ jobs }) => jobs.state.eq("done"))
      .limit(2)
      .toSQL()
    expect(q.sql).toBe(
      'WITH "sumak_rows" AS MATERIALIZED (SELECT "job_id" FROM "jobs" WHERE (("state" = $1) AND ("org_id" = $2)) LIMIT $3 FOR UPDATE) DELETE FROM "jobs" WHERE ("job_id") IN (SELECT "job_id" FROM "sumak_rows")',
    )
    expect(q.params).toEqual(["done", 7, 2])
  })

  it("needs a primary key, a limit and no CTE of the same name", () => {
    expect(() => pg.deleteFrom("bare").allRows().limit(1).toSQL()).toThrow("without a primary key")
    expect(() => pg.deleteFrom("jobs").allRows().orderBy("pri").toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
    const named = pg
      .deleteFrom("jobs")
      .with("sumak_rows", pg.selectFrom("bare").select("n"))
      .allRows()
      .limit(1)
    expect(() => named.toSQL()).toThrow("rename yours")
    const { primaryKey: _, ...node } = pg.deleteFrom("jobs").allRows().limit(1).build()
    expect(() => new PgPrinter().print(node)).toThrow(InvalidNodeError)
  })
})

describe("UPDATE and DELETE with a limit on SQL Server", () => {
  it("writes through a CTE with TOP", () => {
    const q = mssql
      .update("jobs")
      .set(({ jobs }) => ({ state: "run", pri: jobs.pri.add(1) }))
      .where(({ jobs }) => jobs.state.eq("new"))
      .orderBy("pri", "DESC")
      .limit(2)
      .returning("job_id", "state")
      .toSQL()
    expect(q.sql).toBe(
      "WITH [sumak_rows] AS (SELECT TOP (@p0) * FROM [jobs] WHERE ([state] = @p1) ORDER BY [pri] DESC) UPDATE [sumak_rows] SET [state] = @p2, [pri] = ([pri] + @p3) OUTPUT INSERTED.[job_id], INSERTED.[state]",
    )
    expect(q.params).toEqual([2, "new", "run", 1])
    expect(
      mssql.deleteFrom("jobs").allRows().orderBy("pri").limit(2).returning("job_id").toSQL().sql,
    ).toBe(
      "WITH [sumak_rows] AS (SELECT TOP (@p0) * FROM [jobs] ORDER BY [pri] ASC) DELETE FROM [sumak_rows] OUTPUT DELETED.[job_id]",
    )
  })

  it("reads the target through the CTE inside a subquery", () => {
    const q = mssql
      .update("jobs")
      .set(({ jobs }) => ({
        pri: scalar(
          mssql
            .selectFrom("bare")
            .select("n")
            .where(({ bare }) => bare.n.eq(jobs.pri)),
        ) as never,
      }))
      .allRows()
      .limit(2)
      .toSQL()
    expect(q.sql).toContain("= [sumak_rows].[pri])")
    expect(q.sql).not.toContain("[jobs].")
  })

  it("scopes the limited rows to the tenant and needs a limit", () => {
    const db = sumak({ dialect: mssqlDialect(), schema, plugins: [tenant()] })
    expect(db.deleteFrom("jobs").allRows().limit(2).toSQL().sql).toBe(
      "WITH [sumak_rows] AS (SELECT TOP (@p0) * FROM [jobs] WHERE ([org_id] = @p1)) DELETE FROM [sumak_rows]",
    )
    expect(() => mssql.deleteFrom("jobs").allRows().orderBy("pri").toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
  })
})
