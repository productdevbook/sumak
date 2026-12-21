import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidQueryError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { count, rowNumber } from "../../src/query/functions.ts"
import { values } from "../../src/query/sources.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

type AnyDb = any

const schema = defineSchema({
  tables: {
    job: { id: integer().primaryKey(), state: text().notNull(), ownerId: integer() },
    owner: { key: integer().primaryKey(), name: text().notNull() },
  },
})

const db: AnyDb = sumak({ dialect: mssqlDialect(), schema })
const jobs = () => db.selectFrom("job").select("id")
const joined = (method = "innerJoin") =>
  db
    .selectFrom("job", "j")
    [method]("owner", ({ j, owner }: AnyDb) => owner.key.eq(j.ownerId))
    .select("id", "name")
const update = { mode: "update" } as const

describe("row locks as table hints on SQL Server", () => {
  it("claims one row: TOP, UPDLOCK, ROWLOCK, READPAST", () => {
    const q = jobs()
      .where(({ job }: AnyDb) => job.state.eq("ready"))
      .orderBy("id")
      .limit(1)
      .lock({ mode: "update", skipLocked: true })
      .toSQL()
    expect(q.sql).toBe(
      "SELECT TOP (@p0) [id] FROM [job] WITH (UPDLOCK, ROWLOCK, READPAST) WHERE ([state] = @p1) ORDER BY [id] ASC",
    )
    expect(q.params).toEqual([1, "ready"])
  })

  it.each([
    [update, "UPDLOCK, ROWLOCK"],
    [{ mode: "update", noWait: true }, "UPDLOCK, ROWLOCK, NOWAIT"],
    [{ mode: "share" }, "REPEATABLEREAD, ROWLOCK"],
    [{ mode: "share", skipLocked: true }, "REPEATABLEREAD, ROWLOCK, READPAST"],
    [{ mode: "share", noWait: true }, "REPEATABLEREAD, ROWLOCK, NOWAIT"],
  ])("%j prints WITH (%s)", (options, hints) => {
    expect(jobs().lock(options).toSQL().sql).toBe(`SELECT [id] FROM [job] WITH (${hints})`)
  })

  it("hints every base table, after its alias, or only the tables of `of`", () => {
    const hint = "WITH (UPDLOCK, ROWLOCK)"
    const on = "ON ([owner].[key] = [j].[ownerId])"
    expect(joined().lock(update).toSQL().sql).toBe(
      `SELECT [id], [name] FROM [job] AS [j] ${hint} INNER JOIN [owner] ${hint} ${on}`,
    )
    expect(
      joined()
        .lock({ ...update, of: ["owner"] })
        .toSQL().sql,
    ).toBe(`SELECT [id], [name] FROM [job] AS [j] INNER JOIN [owner] ${hint} ${on}`)
    expect(() =>
      joined()
        .lock({ ...update, of: ["job"] })
        .toSQL(),
    ).toThrow(InvalidQueryError)
  })

  it("does not lock the tables of a subquery, even when it reads the same source", () => {
    const base = jobs()
    const locked = base
      .where(({ job }: AnyDb) => job.id.in(base.where(({ job: j }: AnyDb) => j.id.gt(1))))
      .lock(update)
    expect(locked.toSQL().sql).toBe(
      "SELECT [id] FROM [job] WITH (UPDLOCK, ROWLOCK) WHERE ([id] IN (SELECT [id] FROM [job] WHERE ([id] > @p0)))",
    )
  })

  it("locks inside a CTE or a subquery that asks for it", () => {
    const next = jobs().orderBy("id").limit(2).lock(update)
    expect(db.with("next", next).selectFrom("next").select("id").toSQL().sql).toBe(
      "WITH [next] AS (SELECT TOP (@p0) [id] FROM [job] WITH (UPDLOCK, ROWLOCK) ORDER BY [id] ASC) SELECT [id] FROM [next]",
    )
  })

  const refusals: [string, () => AnyDb, string][] = [
    ["a derived source", () => db.selectFrom(jobs().as("d")).select("id"), 'on "d", which is not'],
    [
      "a CTE",
      () => db.with("c", jobs()).selectFrom("c").select("id"),
      'on "c", which is not a table of the database',
    ],
    [
      "VALUES",
      () => jobs().crossJoin(values("v", [{ n: 1 }])),
      'on "v", which is not a table of the database',
    ],
    ["DISTINCT", () => jobs().distinct(), "with DISTINCT"],
    ["DISTINCT ON", () => jobs().distinctOn("id").orderBy("id"), "with a row lock"],
    ["GROUP BY", () => jobs().groupBy("id"), "with GROUP BY or HAVING"],
    ["an aggregate", () => db.selectFrom("job").select({ n: count() }), "with an aggregate"],
    [
      "a window",
      () =>
        db
          .selectFrom("job")
          .select(({ job }: AnyDb) => ({ n: rowNumber().over({ orderBy: [job.id.asc()] }) })),
      "with a window function",
    ],
    ["a set operation", () => jobs().union(jobs()), "with a set operation"],
    ["the nullable side of LEFT JOIN", () => joined("leftJoin"), 'on "owner", the side'],
    ["the nullable side of RIGHT JOIN", () => joined("rightJoin"), 'on "j", the side'],
    ["the nullable side of FULL JOIN", () => joined("fullJoin"), 'on "j", the side'],
  ]

  it.each(refusals)("refuses %s", (_name, build, message) => {
    const run = () => build().lock(update).toSQL()
    expect(run).toThrow(UnsupportedDialectFeatureError)
    expect(run).toThrow(message)
  })

  it("refuses a lock in the right operand of a set operation", () => {
    expect(() => jobs().union(jobs().lock(update)).toSQL()).toThrow("with a set operation")
  })

  it("`of` makes a query with other sources lockable", () => {
    const q = joined("leftJoin").lock({ ...update, of: ["j"] })
    expect(q.toSQL().sql).toContain(
      "FROM [job] AS [j] WITH (UPDLOCK, ROWLOCK) LEFT JOIN [owner] ON",
    )
    const cte = db
      .with("c", jobs())
      .selectFrom("job")
      .innerJoin("c", ({ job, c }: AnyDb) => c.id.eq(job.id))
      .select("state")
      .lock({ ...update, of: ["job"] })
    expect(cte.toSQL().sql).toContain("FROM [job] WITH (UPDLOCK, ROWLOCK) INNER JOIN [c] ON")
  })

  it("no_key_update and key_share still throw on SQL Server and MySQL", () => {
    const mysql: AnyDb = sumak({ dialect: mysqlDialect(), schema })
    for (const mode of ["no_key_update", "key_share"]) {
      expect(() => jobs().lock({ mode }).toSQL()).toThrow(UnsupportedDialectFeatureError)
      expect(() => mysql.selectFrom("job").select("id").lock({ mode }).toSQL()).toThrow(
        UnsupportedDialectFeatureError,
      )
    }
  })

  it("SQLite still refuses", () => {
    const sqlite = sumak({ dialect: sqliteDialect(), schema })
    expect(() => sqlite.selectFrom("job").select("id").lock(update).toSQL()).toThrow(
      "FOR UPDATE/SHARE is not supported in sqlite",
    )
  })
})
