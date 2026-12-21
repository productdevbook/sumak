import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver, QueryEvent } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import {
  ConflictingClausesError,
  InvalidArgumentError,
  ResultValidationError,
} from "../../src/errors.ts"
import {
  caslAuthz,
  dataMasking,
  multiTenant,
  queryLimit,
  softDelete,
  sql,
  val,
} from "../../src/index.ts"
import type { OffsetPage } from "../../src/index.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { count, max, rowNumber, upper } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"
import { selectSchema } from "../../src/validate.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      team: integer().notNull(),
      gone: boolean().notNull().defaultTo(false),
    },
    posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
  },
})

type Statement = [sql: string, params: readonly unknown[]]

function recording(dialect: Parameters<typeof sumak>[0]["dialect"]) {
  const seen: Statement[] = []
  const driver: Driver = mockDriver(dialect.name, {
    connection: "single",
    query: async (text, params) => {
      seen.push([text, params])
      return text.includes("sumak_total") ? [{ sumak_total: "45" }] : [{ id: 1 }]
    },
    execute: async () => ({ affected: 0 }),
  })
  return { db: sumak({ dialect, schema, driver }), seen }
}

describe("paginate() statements", () => {
  const run = async (dialect: Parameters<typeof sumak>[0]["dialect"]) => {
    const { db, seen } = recording(dialect)
    const page = await db
      .selectFrom("users")
      .select("id")
      .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id).and(posts.title.eq("t")))
      .where(({ users }) => users.team.eq(3))
      .orderBy(({ users }) => users.id)
      .paginate({ page: 3, pageSize: 20 })
    expect(page).toEqual({ rows: [{ id: 1 }], total: 45, page: 3, pageSize: 20, pageCount: 3 })
    return seen
  }

  it("counts with the same FROM, joins and WHERE and no ORDER BY, on every dialect", async () => {
    expect(await run(pgDialect())).toEqual([
      [
        'SELECT "id" FROM "users" LEFT JOIN "posts" ON (("posts"."userId" = "users"."id") AND ("posts"."title" = $1)) WHERE ("users"."team" = $2) ORDER BY "users"."id" ASC LIMIT $3 OFFSET $4',
        ["t", 3, 20, 40],
      ],
      [
        'SELECT COUNT(*) AS "sumak_total" FROM "users" LEFT JOIN "posts" ON (("posts"."userId" = "users"."id") AND ("posts"."title" = $1)) WHERE ("users"."team" = $2)',
        ["t", 3],
      ],
    ])
    expect((await run(sqliteDialect()))[1]).toEqual([
      'SELECT COUNT(*) AS "sumak_total" FROM "users" LEFT JOIN "posts" ON (("posts"."userId" = "users"."id") AND ("posts"."title" = ?)) WHERE ("users"."team" = ?)',
      ["t", 3],
    ])
    expect((await run(mysqlDialect()))[1]).toEqual([
      "SELECT COUNT(*) AS `sumak_total` FROM `users` LEFT JOIN `posts` ON ((`posts`.`userId` = `users`.`id`) AND (`posts`.`title` = ?)) WHERE (`users`.`team` = ?)",
      ["t", 3],
    ])
    expect((await run(mssqlDialect()))[1]).toEqual([
      "SELECT COUNT(*) AS [sumak_total] FROM [users] LEFT JOIN [posts] ON (([posts].[userId] = [users].[id]) AND ([posts].[title] = @p0)) WHERE ([users].[team] = @p1)",
      ["t", 3],
    ])
  })

  it("keeps option() at the end of the statement that counts a distinct query", async () => {
    const { db, seen } = recording(mssqlDialect())
    await db
      .selectFrom("users")
      .select("team")
      .distinct()
      .orderBy("team")
      .option({ mssql: ["RECOMPILE"] })
      .paginate({ page: 1, pageSize: 5 })
    expect(seen[1]![0]).toBe(
      "SELECT COUNT(*) AS [sumak_total] FROM (SELECT DISTINCT [team] FROM [users]) AS [sumak_t] OPTION (RECOMPILE)",
    )
  })

  it("counts a distinct query as a subquery, on every dialect, with its CTEs in front", async () => {
    const wrapped = async (dialect: Parameters<typeof sumak>[0]["dialect"]) => {
      const { db, seen } = recording(dialect)
      await db
        .with("t", db.selectFrom("posts").select("userId"))
        .selectFrom("t")
        .select("userId")
        .distinct()
        .orderBy("userId")
        .paginate({ page: 1, pageSize: 5 })
      return seen[1]![0]
    }
    expect(await wrapped(pgDialect())).toBe(
      'WITH "t" AS (SELECT "userId" FROM "posts") SELECT COUNT(*) AS "sumak_total" FROM (SELECT DISTINCT "userId" FROM "t") AS "sumak_t"',
    )
    expect(await wrapped(sqliteDialect())).toBe(
      'WITH "t" AS (SELECT "userId" FROM "posts") SELECT COUNT(*) AS "sumak_total" FROM (SELECT DISTINCT "userId" FROM "t") AS "sumak_t"',
    )
    expect(await wrapped(mysqlDialect())).toBe(
      "WITH `t` AS (SELECT `userId` FROM `posts`) SELECT COUNT(*) AS `sumak_total` FROM (SELECT DISTINCT `userId` FROM `t`) AS `sumak_t`",
    )
    expect(await wrapped(mssqlDialect())).toBe(
      "WITH [t] AS (SELECT [userId] FROM [posts]) SELECT COUNT(*) AS [sumak_total] FROM (SELECT DISTINCT [userId] FROM [t]) AS [sumak_t]",
    )
  })

  it("drops the row lock from the count", async () => {
    const { db, seen } = recording(pgDialect())
    await db
      .selectFrom("users")
      .select("id")
      .lock({ mode: "update" })
      .paginate({ page: 1, pageSize: 5 })
    expect(seen[0]![0]).toContain("FOR UPDATE")
    expect(seen[1]![0]).toBe('SELECT COUNT(*) AS "sumak_total" FROM "users"')
  })

  it("counts distinctOn as a subquery", async () => {
    const { db, seen } = recording(pgDialect())
    await db
      .selectFrom("users")
      .select("id", "team")
      .distinctOn("team")
      .orderBy("team")
      .paginate({ page: 1, pageSize: 5 })
    expect(seen[1]![0]).toBe(
      'SELECT COUNT(*) AS "sumak_total" FROM (SELECT DISTINCT ON ("team") "id", "team" FROM "users" ORDER BY "team" ASC) AS "sumak_t"',
    )
    for (const dialect of [mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      const other = recording(dialect)
      await other.db
        .selectFrom("users")
        .select("id", "team")
        .distinctOn("team")
        .orderBy("team")
        .paginate({ page: 1, pageSize: 5 })
      const counted = other.seen[1]![0]
      expect(counted).toMatch(/^SELECT COUNT\(\*\) AS .sumak_total. FROM \(SELECT /)
      expect(counted).toContain("ROW_NUMBER() OVER (PARTITION BY ")
      expect(counted.includes("sumak_o0] ASC")).toBe(false)
    }
  })

  it("counts a select list that may return more rows as a subquery", async () => {
    const { db, seen } = recording(pgDialect())
    await db
      .selectFrom("users")
      .select({ n: sql<number>`generate_series(1, 3)` })
      .paginate({ page: 1, pageSize: 5 })
    expect(seen[1]![0]).toContain("FROM (SELECT generate_series(1, 3)")
  })

  it("counts a query without FROM", async () => {
    const { db, seen } = recording(sqliteDialect())
    await db.select(() => ({ one: val(1) })).paginate({ page: 1, pageSize: 5 })
    expect(seen[1]).toEqual(['SELECT COUNT(*) AS "sumak_total"', []])
  })
})

let raw: Database.Database

beforeEach(() => {
  raw = new Database(":memory:")
})

afterEach(() => {
  raw.close()
})

async function open(options: Partial<Parameters<typeof sumak>[0]> = {}) {
  const base = {
    dialect: sqliteDialect(),
    schema,
    driver: betterSqlite3Driver(raw as unknown as BetterSqlite3Database),
  }
  const db = sumak(base)
  await applyMigration(db, {}, schema)
  await db
    .insertInto("users")
    .values(
      ["a", "b", "c", "d", "e", "e", "e"].map((name, i) => ({
        name,
        team: i % 3,
        gone: i === 0,
      })),
    )
    .exec()
  await db
    .insertInto("posts")
    .values([1, 1, 2, 3].map((userId) => ({ userId, title: `t${userId}` })))
    .exec()
  return sumak({ ...base, ...options } as typeof base)
}

describe("paginate() results", () => {
  it("returns the page and the totals, and no rows past the end", async () => {
    const db = await open()
    const q = db.selectFrom("users").select("id").orderBy("id")
    const last = await q.paginate({ page: 3, pageSize: 3 })
    expectTypeOf(last).toEqualTypeOf<OffsetPage<{ id: number }>>()
    expect(last).toEqual({ rows: [{ id: 7 }], total: 7, page: 3, pageSize: 3, pageCount: 3 })
    expect(await q.paginate({ page: 9, pageSize: 3 })).toEqual({
      rows: [],
      total: 7,
      page: 9,
      pageSize: 3,
      pageCount: 3,
    })
    expect(
      await q.where(({ users }) => users.id.gt(99)).paginate({ page: 1, pageSize: 3 }),
    ).toEqual({ rows: [], total: 0, page: 1, pageSize: 3, pageCount: 0 })
  })

  it("the total is the row count of the query without the page, for every shape", async () => {
    const db = await open()
    const users = () => db.selectFrom("users")
    const shapes = {
      plain: users().select("id"),
      where: users()
        .select("id")
        .where(({ users }) => users.team.eq(1)),
      join: users()
        .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
        .select("title"),
      scalarFunction: users().select(({ users }) => ({ up: upper(users.name) })),
      distinct: users().select("name").distinct(),
      distinctOn: users().select("id", "team").distinctOn("team").orderBy("team").orderBy("id"),
      groupBy: users()
        .select(({ users }) => ({ team: users.team, n: count() }))
        .groupBy("team"),
      having: users()
        .select(({ users }) => ({ team: users.team, n: count() }))
        .groupBy("team")
        .having(count().gt(2)),
      aggregate: users().select({ n: count() }),
      nestedAggregate: users().select(({ users }) => ({ top: max(users.id).add(1) })),
      window: users().select(({ users }) => ({
        n: rowNumber().over({ orderBy: [users.id] }),
      })),
      windowOverAggregate: users().select(({ users }) => ({
        n: max(count()).over({ orderBy: [max(users.id)] }),
      })),
      union: users()
        .select("name")
        .union(db.selectFrom("posts").select(({ posts }) => ({ name: posts.title }))),
      cte: db.with("t", users().select("team").distinct()).selectFrom("t").select("team"),
      raw: users().select({ n: sql<number>`count(*)` }),
    }
    for (const [name, query] of Object.entries(shapes)) {
      const all = (await query.many()) as unknown[]
      const { total, rows } = await query.paginate({ page: 1, pageSize: 2 })
      expect(total, name).toBe(all.length)
      expect(rows, name).toHaveLength(Math.min(2, all.length))
    }
  })

  it("counts what the row scoping plugins leave, wrapped or not", async () => {
    const db = await open({
      plugins: [
        multiTenant({ tables: ["users"], column: "team", tenantId: () => 0 }),
        softDelete({ tables: ["users"], column: "gone", flag: "boolean" }),
      ],
    })
    const q = db.selectFrom("users").select("name").orderBy("name")
    expect(await q.paginate({ page: 1, pageSize: 1 })).toMatchObject({
      rows: [{ name: "d" }],
      total: 2,
    })
    expect((await q.distinct().paginate({ page: 1, pageSize: 1 })).total).toBe(2)
    expect((await q.includeDeleted().paginate({ page: 1, pageSize: 1 })).total).toBe(3)
    expect((await q.distinct().includeDeleted().paginate({ page: 1, pageSize: 1 })).total).toBe(3)
  })

  it("counts and pages only the rows an ability allows", async () => {
    const { can, build } = new AbilityBuilder(createMongoAbility)
    can("read", "User", { team: 1 })
    const db = await open({
      plugins: [caslAuthz({ ability: build(), subjects: { users: "User" } })],
    })
    const q = db.selectFrom("users").select("id")
    expect((await q.orderBy("id").paginate({ page: 1, pageSize: 1 })).total).toBe(2)
    expect((await q.distinct().orderBy("id").paginate({ page: 1, pageSize: 1 })).total).toBe(2)
    const page = await q.cursor(({ users }) => users.id, { limit: 5 }).page()
    expect(page.rows).toEqual([{ id: 2 }, { id: 5 }])
  })

  it("keeps the count apart from queryLimit, result plugins and validateWith", async () => {
    const seen: QueryEvent[] = []
    const db = await open({
      plugins: [
        queryLimit({ maxRows: 2 }),
        dataMasking({ rules: [{ column: "name", mask: () => "***" }] }),
      ],
      onQuery: (event) => seen.push(event),
    })
    const page = await db
      .selectFrom("users")
      .select("id", "name")
      .orderBy("id")
      .paginate({ page: 2, pageSize: 3 })
    expect(page.total).toBe(7)
    expect(page.rows.map((r) => r.name)).toEqual(["***", "***", "***"])
    expect(seen.filter((e) => e.phase === "end")).toHaveLength(2)
    const distinct = db.selectFrom("users").select("id").distinct().orderBy("id")
    expect((await distinct.paginate({ page: 1, pageSize: 3 })).total).toBe(7)

    const labels = async (run: () => Promise<unknown>) => {
      seen.length = 0
      await run()
      return seen.filter((e) => e.phase === "end").map((e) => e.label)
    }
    const named = distinct.label("users.list")
    expect(await labels(() => named.paginate({ page: 1, pageSize: 3 }))).toEqual([
      "users.list",
      "users.list",
    ])
    expect(await labels(() => named.paginate({ page: 1, pageSize: 3, label: "run" }))).toEqual([
      "run",
      "run",
    ])
    const keyed = db
      .selectFrom("users")
      .select("id")
      .cursor(({ users }) => users.id, { limit: 2 })
      .label("users.page")
    expect(await labels(() => keyed.page())).toEqual(["users.page"])
    expect(await labels(() => keyed.page({ label: "run" }))).toEqual(["run"])

    const checked = db
      .selectFrom("users")
      .selectAll()
      .orderBy("id")
      .validateWith(selectSchema(schema, "users"))
    expect((await checked.paginate({ page: 1, pageSize: 2 })).rows).toHaveLength(2)
    const never = db
      .selectFrom("users")
      .select("id")
      .validateWith({
        "~standard": { version: 1, vendor: "t", validate: () => ({ issues: [{ message: "no" }] }) },
      })
    await expect(never.paginate({ page: 1, pageSize: 2 })).rejects.toThrow(ResultValidationError)
  })

  it("refuses a page that is not an integer from 1, and its own LIMIT or OFFSET", async () => {
    const db = await open()
    const q = db.selectFrom("users").select("id")
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "1"]) {
      await expect(q.paginate({ page: bad as number, pageSize: 5 })).rejects.toThrow(
        InvalidArgumentError,
      )
      await expect(q.paginate({ page: 1, pageSize: bad as number })).rejects.toThrow(
        InvalidArgumentError,
      )
    }
    for (const limited of [
      q.limit(5),
      q.offset(5),
      q.cursor(({ users }) => users.id, { limit: 5 }),
    ]) {
      await expect(limited.paginate({ page: 1, pageSize: 5 })).rejects.toThrow(
        ConflictingClausesError,
      )
    }
  })
})
