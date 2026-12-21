import { describe, expect, it } from "vitest"

import {
  ConflictingClausesError,
  InvalidArgumentError,
  InvalidQueryError,
} from "../../src/errors.ts"
import type { TableHints } from "../../src/index.ts"
import { subqueryFlattening } from "../../src/optimize/rules.ts"
import { jsonElements } from "../../src/query/table-functions.ts"
import { mariadb, mssql, mysql, pg, sqlite } from "./from-fixture.ts"

const hints = {
  mysql: { useIndex: ["idx_a"] },
  mssql: { table: ["NOLOCK"] },
  sqlite: { indexedBy: "idx_a" },
} as const

describe("table hints", () => {
  it("each dialect prints its own and ignores the others", () => {
    expect(mysql.selectFrom("orders", { hints }).select("id").toSQL().sql).toBe(
      "SELECT `id` FROM `orders` USE INDEX (`idx_a`)",
    )
    expect(mariadb.selectFrom("orders", { hints }).select("id").toSQL().sql).toBe(
      "SELECT `id` FROM `orders` USE INDEX (`idx_a`)",
    )
    expect(mssql.selectFrom("orders", { hints }).select("id").toSQL().sql).toBe(
      "SELECT [id] FROM [orders] WITH (NOLOCK)",
    )
    expect(sqlite.selectFrom("orders", { hints }).select("id").toSQL().sql).toBe(
      'SELECT "id" FROM "orders" INDEXED BY "idx_a"',
    )
    expect(pg.selectFrom("orders", { hints }).select("id").toSQL().sql).toBe(
      'SELECT "id" FROM "orders"',
    )
  })

  it("come after the alias", () => {
    const on = (db: typeof mysql, given: TableHints) =>
      db.selectFrom("orders", "o", { hints: given }).select("id").toSQL().sql
    expect(on(mysql, { mysql: { forceIndex: ["a", "b"], ignoreIndex: ["c"] } })).toBe(
      "SELECT `id` FROM `orders` AS `o` FORCE INDEX (`a`, `b`) IGNORE INDEX (`c`)",
    )
    expect(
      on(mssql as never, { mssql: { table: ["UPDLOCK", "ROWLOCK"], index: ["a", "b"] } }),
    ).toBe("SELECT [id] FROM [orders] AS [o] WITH (UPDLOCK, ROWLOCK, INDEX([a], [b]))")
    expect(on(sqlite as never, { sqlite: { notIndexed: true } })).toBe(
      'SELECT "id" FROM "orders" AS "o" NOT INDEXED',
    )
  })

  it("are fields of the AST, and names are quoted", () => {
    const node = mysql
      .selectFrom("orders", { hints: { mysql: { useIndex: ["a`) x"] } } })
      .select("id")
      .build()
    expect(node.from).toMatchObject({ hints: { mysql: { useIndex: ["a`) x"] } } })
    expect(mysql.compile(node).sql).toBe("SELECT `id` FROM `orders` USE INDEX (`a``) x`)")
  })

  it("refuse anything outside the lists", () => {
    const from = (given: unknown) => () => mssql.selectFrom("orders", { hints: given as never })
    expect(from({ mssql: { table: ["NOLOCK) --"] } })).toThrow(InvalidArgumentError)
    expect(from({ mssql: { table: "NOLOCK" } })).toThrow(InvalidArgumentError)
    expect(from({ mssql: { index: [] } })).toThrow("at least one index name")
    expect(from({ mysql: { useIndex: [""] } })).toThrow("takes an index name")
    expect(from({ mysql: { useindex: ["a"] } })).toThrow('hints.mysql has no "useindex"')
    expect(from({ postgres: {} })).toThrow('hints has no "postgres"')
    expect(from({ sqlite: {} })).toThrow('{ indexedBy: "name" } or { notIndexed: true }')
    expect(from({ mysql: { useIndex: ["a"], forceIndex: ["b"] } })).toThrow(ConflictingClausesError)
    expect(from({ sqlite: { indexedBy: "a", notIndexed: true } })).toThrow(ConflictingClausesError)
  })

  it("a hand-built node is checked when it is printed", () => {
    const node = mssql.selectFrom("orders").select("id").build()
    const bad = {
      ...node,
      from: { ...node.from, hints: { mssql: { table: ["1) DROP TABLE x"] } } },
    }
    expect(() => mssql.compile(bad as never)).toThrow(InvalidArgumentError)
    const options = { ...node, options: { mssql: ["RECOMPILE) DROP"] } }
    expect(() => mssql.compile(options as never)).toThrow(InvalidArgumentError)
  })

  it("a list changed later does not change the query", () => {
    const useIndex = ["a"]
    const query = mysql.selectFrom("orders", { hints: { mysql: { useIndex } } }).select("id")
    useIndex.push("b")
    expect(query.toSQL().sql).toBe("SELECT `id` FROM `orders` USE INDEX (`a`)")
  })
})

describe("table hints with a row lock on SQL Server", () => {
  it("share one WITH, each hint once", () => {
    expect(
      mssql
        .selectFrom("orders", "o", {
          hints: { mssql: { table: ["ROWLOCK", "HOLDLOCK"], index: ["a"] } },
        })
        .select("id")
        .lock({ mode: "update" })
        .toSQL().sql,
    ).toBe("SELECT [id] FROM [orders] AS [o] WITH (UPDLOCK, ROWLOCK, HOLDLOCK, INDEX([a]))")
  })

  it("a table function has no row to lock", () => {
    const query = mssql
      .selectFrom("users")
      .crossJoinLateral(({ users }) => jsonElements(users.tags, { type: "text" }).as("t"))
      .select(({ users }) => ({ id: users.id }))
    expect(() => query.lock({ mode: "update" }).toSQL()).toThrow('on "t"')
    expect(query.lock({ mode: "update", of: ["users"] }).toSQL().sql).toBe(
      "SELECT [users].[id] AS [id] FROM [users] WITH (UPDLOCK, ROWLOCK) CROSS APPLY OPENJSON([users].[tags]) WITH (value nvarchar(max) '$') AS [t]",
    )
  })
})

describe("option()", () => {
  it("stays at the end of the statement when distinctOn() is rewritten", () => {
    const { sql } = mssql
      .selectFrom("orders")
      .select("id", "total")
      .distinctOn("userId")
      .orderBy("userId")
      .option({ mssql: ["RECOMPILE"] })
      .toSQL()
    expect(sql.match(/OPTION/g)).toHaveLength(1)
    expect(sql).toMatch(/ OPTION \(RECOMPILE\)$/)
  })

  it("prints OPTION once at the end on SQL Server, and nothing elsewhere", () => {
    const query = (db: typeof mssql) =>
      db
        .selectFrom("orders")
        .select("id")
        .option({ mssql: ["RECOMPILE"] })
        .option({ mssql: [{ maxdop: 1 }, { maxrecursion: 50 }, "FORCE ORDER"] })
        .where(({ orders }) => orders.total.gt(1))
        .orderBy("id")
        .toSQL().sql
    expect(query(mssql)).toBe(
      "SELECT [id] FROM [orders] WHERE ([total] > @p0) ORDER BY [id] ASC OPTION (RECOMPILE, MAXDOP 1, MAXRECURSION 50, FORCE ORDER)",
    )
    expect(query(pg as never)).toBe(
      'SELECT "id" FROM "orders" WHERE ("total" > $1) ORDER BY "id" ASC',
    )
    expect(query(mysql as never)).not.toContain("OPTION")
    expect(query(sqlite as never)).not.toContain("OPTION")
  })

  it("belongs to the whole set operation, INSERT … SELECT included", () => {
    const ids = () => mssql.selectFrom("orders").select("id")
    expect(
      ids()
        .union(mssql.selectFrom("users").select("id"))
        .option({ mssql: ["HASH JOIN"] })
        .toSQL().sql,
    ).toBe("SELECT [id] FROM [orders] UNION SELECT [id] FROM [users] OPTION (HASH JOIN)")
    expect(() => ids().union(ids().option({ mssql: ["RECOMPILE"] }))).toThrow(InvalidQueryError)
    expect(
      mssql
        .insertInto("orders")
        .fromSelect(
          ["total"],
          mssql
            .selectFrom("orders")
            .select("total")
            .option({ mssql: ["RECOMPILE"] }),
        )
        .toSQL().sql,
    ).toBe("INSERT INTO [orders] ([total]) SELECT [total] FROM [orders] OPTION (RECOMPILE)")
  })

  it("moves to the outer query that count() builds", () => {
    const query = mssql
      .selectFrom("orders")
      .select("id")
      .option({ mssql: ["RECOMPILE"] })
    expect(query.toCountSQL().sql).toBe(
      "SELECT COUNT(*) AS [count] FROM (SELECT 1 AS [sumak_one] FROM [orders]) AS [sumak_count] OPTION (RECOMPILE)",
    )
  })

  it("has a line of its own in the pretty layout", () => {
    const query = mssql
      .selectFrom("orders")
      .select("id")
      .option({ mssql: ["RECOMPILE"] })
    expect(query.toSQL({ pretty: true }).sql).toBe("SELECT [id]\nFROM [orders]\nOPTION (RECOMPILE)")
  })

  it("is refused inside a statement on SQL Server", () => {
    const inner = mssql
      .selectFrom("orders")
      .select("id")
      .option({ mssql: ["RECOMPILE"] })
    expect(() => mssql.selectFrom(inner.as("q")).select("id").toSQL()).toThrow(
      "Call it on the outer query",
    )
    expect(() => mssql.with("q", inner).selectFrom("q").select("id").toSQL()).toThrow(
      InvalidQueryError,
    )
  })

  it("takes only the listed hints", () => {
    const option = (given: unknown) => () => mssql.selectFrom("orders").option(given as never)
    expect(option({ mssql: ["USE PLAN"] })).toThrow("it takes one of: RECOMPILE")
    expect(option({ mssql: [{ maxdop: 1.5 }] })).toThrow("whole number from 0 to 32767")
    expect(option({ mssql: [{ maxdop: 32_768 }] })).toThrow(InvalidArgumentError)
    expect(option({ mssql: [{ maxdop: 1, maxrecursion: 1 }] })).toThrow(InvalidArgumentError)
    expect(option({ mssql: [] })).toThrow("at least one hint")
    expect(option({ mysql: ["x"] })).toThrow('option() has no "mysql"')
  })

  it("keeps a derived table that has it from being flattened", () => {
    const inner = mssql
      .selectFrom("orders")
      .selectAll()
      .option({ mssql: ["RECOMPILE"] })
    expect(subqueryFlattening.match(mssql.selectFrom(inner.as("q")).selectAll().build())).toBe(
      false,
    )
  })
})
