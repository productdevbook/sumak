import { createMongoAbility } from "@casl/ability"
import { describe, expect, expectTypeOf, it } from "vitest"

import type { Driver } from "../../src/driver/types.ts"
import {
  caslAuthz,
  InvalidQueryError,
  MissingDriverError,
  multiTenant,
  queryLimit,
  softDelete,
  sumak,
  UnknownColumnError,
} from "../../src/index.ts"
import { count, lower, sum } from "../../src/pg.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { mockDriver } from "../helpers/driver.ts"
import { dialects, makeDb, tables } from "./fixture.ts"
import { namedDb } from "./names-fixture.ts"

const db = makeDb(dialects.pg)

// oxlint-disable-next-line typescript/no-explicit-any
type Loose = any

const wrapped = (inner: string) => `SELECT COUNT(*) AS "count" FROM (${inner}) AS "sumak_count"`

describe("db.count()", () => {
  it("counts a table, with or without a condition, on every dialect", () => {
    expect(db.toCountSQL("users")).toMatchObject({
      sql: 'SELECT COUNT(*) AS "count" FROM "users"',
      params: [],
    })
    const active = (d: unknown) =>
      (makeDb(d as typeof dialects.pg) as unknown as typeof db).toCountSQL("users", ({ users }) =>
        users.active.eq(true),
      ).sql
    expect(active(dialects.pg)).toBe(
      'SELECT COUNT(*) AS "count" FROM "users" WHERE ("active" = $1)',
    )
    expect(active(dialects.mysql)).toBe(
      "SELECT COUNT(*) AS `count` FROM `users` WHERE (`active` = ?)",
    )
    expect(active(dialects.sqlite)).toBe(
      'SELECT COUNT(*) AS "count" FROM "users" WHERE ("active" = ?)',
    )
    expect(active(dialects.mssql)).toBe(
      "SELECT COUNT(*) AS [count] FROM [users] WHERE ([active] = @p0)",
    )
  })

  it("counts a CTE", () => {
    expect(
      db.with("authors", db.selectFrom("posts").select("userId")).toCountSQL("authors").sql,
    ).toBe(
      'WITH "authors" AS (SELECT "userId" FROM "posts") SELECT COUNT(*) AS "count" FROM "authors"',
    )
  })

  it("runs the plugins", () => {
    const soft = makeDb(dialects.pg, [softDelete({ tables: ["users"], column: "deletedAt" })])
    expect(soft.toCountSQL("users").sql).toBe(
      'SELECT COUNT(*) AS "count" FROM "users" WHERE ("deletedAt" IS NULL)',
    )
    const tenant = makeDb(dialects.pg, [
      multiTenant({ tables: ["users"], column: "tenantId", tenantId: 7 }),
    ])
    expect(tenant.toCountSQL("users")).toMatchObject({
      sql: 'SELECT COUNT(*) AS "count" FROM "users" WHERE ("tenantId" = $1)',
      params: [7],
    })
  })

  it("checks the columns of the condition", () => {
    expect(() => db.toCountSQL("users", ({ users }) => (users as Loose).agee.eq(1))).toThrow(
      UnknownColumnError,
    )
  })
})

describe("the count of a query", () => {
  it("replaces a select list that cannot change the rows", () => {
    expect(
      db
        .selectFrom("users")
        .select("id", "name")
        .where(({ users }) => users.age.gt(18))
        .toCountSQL(),
    ).toMatchObject({
      sql: wrapped('SELECT 1 AS "sumak_one" FROM "users" WHERE ("age" > $1)'),
      params: [18],
    })
  })

  it("takes a join that would return a name twice", () => {
    const q = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
    expect(q.select(({ users }) => ({ id: users.id })).toCountSQL().sql).toBe(
      wrapped(
        'SELECT 1 AS "sumak_one" FROM "users" INNER JOIN "posts" ON ("posts"."userId" = "users"."id")',
      ),
    )
    expect((q as Loose).selectAll().toCountSQL().sql).toContain('SELECT 1 AS "sumak_one"')
  })

  it("counts groups, distinct rows and set operations as the query returns them", () => {
    expect(db.selectFrom("users").select("name").distinct().toCountSQL().sql).toBe(
      wrapped('SELECT DISTINCT "name" FROM "users"'),
    )
    expect(db.selectFrom("posts").select("userId").groupBy("userId").toCountSQL().sql).toBe(
      wrapped('SELECT 1 AS "sumak_one" FROM "posts" GROUP BY "userId"'),
    )
    expect(
      db
        .selectFrom("users")
        .select("id")
        .union(db.selectFrom("posts").select("id"))
        .orderBy("id")
        .toCountSQL().sql,
    ).toBe(wrapped('SELECT "id" FROM "users" UNION SELECT "id" FROM "posts"'))
  })

  it("keeps an aggregate, which makes one row of the table", () => {
    expect(
      db
        .selectFrom("users")
        .select(({ users }) => ({ total: sum(users.age) }))
        .toCountSQL().sql,
    ).toBe(wrapped('SELECT SUM("age") AS "total" FROM "users"'))
  })

  it("keeps the list another clause reads by alias", () => {
    const years = db.selectFrom("users").select(({ users }) => ({ years: users.age }))
    expect(years.groupBy("years").toCountSQL().sql).toBe(
      wrapped('SELECT "age" AS "years" FROM "users" GROUP BY "years"'),
    )
    expect(years.orderBy("years").limit(5).toCountSQL().sql).toBe(
      wrapped('SELECT "age" AS "years" FROM "users" ORDER BY "years" ASC LIMIT $1'),
    )
  })

  it("drops the lock, and the ordering when no limit needs it", () => {
    const q = db.selectFrom("users").select("id").orderBy("age").lock({ mode: "update" })
    expect(q.toCountSQL().sql).toBe(wrapped('SELECT 1 AS "sumak_one" FROM "users"'))
    expect(q.limit(5).offset(10).toCountSQL()).toMatchObject({
      sql: wrapped('SELECT 1 AS "sumak_one" FROM "users" ORDER BY "age" ASC LIMIT $1 OFFSET $2'),
      params: [5, 10],
    })
  })

  it("keeps the ordering of distinctOn(), which numbers the rows on other databases", () => {
    const latest = (d: unknown) =>
      (makeDb(d as typeof dialects.pg) as unknown as typeof db)
        .selectFrom("posts")
        .select("id")
        .distinctOn("userId")
        .orderBy("userId")
        .toCountSQL().sql
    expect(latest(dialects.pg)).toBe(
      wrapped('SELECT DISTINCT ON ("userId") "id" FROM "posts" ORDER BY "userId" ASC'),
    )
    expect(latest(dialects.mssql)).toBe(
      "SELECT COUNT(*) AS [count] FROM (SELECT [id] FROM (SELECT [id], [userId] AS [sumak_o0], ROW_NUMBER() OVER (PARTITION BY [userId] ORDER BY (SELECT NULL) ASC) AS [sumak_rn] FROM [posts]) AS [sumak_d] WHERE ([sumak_rn] = 1)) AS [sumak_count]",
    )
  })

  it("carries the label of the query", () => {
    const labelled = db.selectFrom("users").select("id").label("users.ids")
    const seen: unknown[] = []
    const hooked = makeDb(dialects.pg)
    hooked.hook("query:before", (ctx) => {
      seen.push((ctx.node as Loose).label, (ctx.node as Loose).from.query?.label)
    })
    hooked.selectFrom("users").select("id").label("users.ids").toCountSQL()
    expect(seen).toEqual(["users.ids", undefined])
    expect(labelled.toCountSQL().sql).toBe(wrapped('SELECT 1 AS "sumak_one" FROM "users"'))
  })

  it("moves a CTE out of the derived table", () => {
    expect(
      db
        .with("authors", db.selectFrom("posts").select("userId"))
        .selectFrom("authors")
        .select("userId")
        .toCountSQL().sql,
    ).toBe(
      'WITH "authors" AS (SELECT "userId" FROM "posts") ' +
        wrapped('SELECT 1 AS "sumak_one" FROM "authors"'),
    )
  })

  it("prints for SQL Server without a bare ORDER BY", () => {
    const ms = makeDb(dialects.mssql) as unknown as typeof db
    const q = ms.selectFrom("users").select("id").orderBy("id")
    expect(q.toCountSQL().sql).toBe(
      "SELECT COUNT(*) AS [count] FROM (SELECT 1 AS [sumak_one] FROM [users]) AS [sumak_count]",
    )
    expect(q.limit(5).toCountSQL().sql).toBe(
      "SELECT COUNT(*) AS [count] FROM (SELECT TOP (@p0) 1 AS [sumak_one] FROM [users] ORDER BY [id] ASC) AS [sumak_count]",
    )
  })

  it("throws for a name that is there twice", () => {
    const twice = db.selectFrom("users").select("id").select("id").distinct()
    expect(() => twice.toCountSQL()).toThrow(InvalidQueryError)
    expect(() => twice.toCountSQL()).toThrow('"id" is there twice')
    const joined = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id)) as Loose
    expect(() => joined.selectAll().distinct().toCountSQL()).toThrow('"id" is there twice')
  })

  it("keeps a function, which may return several rows", () => {
    expect(
      db
        .selectFrom("users")
        .select(({ users }) => ({ low: lower(users.name) }))
        .toCountSQL().sql,
    ).toBe(wrapped('SELECT LOWER("name") AS "low" FROM "users"'))
    expect(
      db
        .selectFrom("posts")
        .select(({ posts }) => ({ userId: posts.userId, n: count() }))
        .groupBy("userId")
        .toCountSQL().sql,
    ).toBe(wrapped('SELECT "userId" AS "userId", COUNT(*) AS "n" FROM "posts" GROUP BY "userId"'))
  })

  it("runs the plugins inside the derived table", () => {
    const inner = (plugin: Parameters<typeof makeDb>[1]) =>
      makeDb(dialects.pg, plugin).selectFrom("users").select("id").toCountSQL()
    expect(inner([softDelete({ tables: ["users"], column: "deletedAt" })]).sql).toBe(
      wrapped('SELECT 1 AS "sumak_one" FROM "users" WHERE ("deletedAt" IS NULL)'),
    )
    expect(
      inner([multiTenant({ tables: ["users"], column: "tenantId", tenantId: 7, strict: true })]),
    ).toMatchObject({
      sql: wrapped('SELECT 1 AS "sumak_one" FROM "users" WHERE ("tenantId" = $1)'),
      params: [7],
    })
    const ability = createMongoAbility([
      { action: "read", subject: "User", conditions: { tenantId: 7 } },
    ]) as Loose
    expect(inner([caslAuthz({ ability, subjects: { users: "User" } })])).toMatchObject({
      sql: wrapped('SELECT 1 AS "sumak_one" FROM "users" WHERE ("tenantId" = $1)'),
      params: [7],
    })
    expect(inner([queryLimit({ maxRows: 50 })]).params).toEqual([50])
  })

  it("uses the database names", () => {
    expect(namedDb("pg").selectFrom("users").select("userName").distinct().toCountSQL().sql).toBe(
      wrapped('SELECT DISTINCT "user_name" AS "userName" FROM "users"'),
    )
  })
})

describe("running a count", () => {
  function open(value: unknown, dialect: unknown = dialects.pg) {
    const sent: string[] = []
    const signals: unknown[] = []
    const driver: Driver = mockDriver((dialect as typeof dialects.pg).name, {
      async query(sql, _params, options) {
        sent.push(sql)
        signals.push(options?.signal)
        return [{ count: value }]
      },
      async execute() {
        return { affected: 0 }
      },
    })
    const live = sumak({
      dialect: dialect as typeof dialects.pg,
      driver,
      schema: defineSchema({ tables }),
    })
    return { live, sent, signals }
  }

  it("resolves a number whatever the driver returns", async () => {
    for (const value of [3, 3n, "3"]) {
      const { live, sent } = open(value)
      expect(await live.count("users")).toBe(3)
      expect(await live.selectFrom("users").select("id").count()).toBe(3)
      expect(sent).toEqual([
        'SELECT COUNT(*) AS "count" FROM "users"',
        wrapped('SELECT 1 AS "sumak_one" FROM "users"'),
      ])
    }
    expectTypeOf(open(1).live.count("users")).toEqualTypeOf<Promise<number>>()
  })

  it("hands the signal to the driver", async () => {
    const { live, signals } = open(1)
    const { signal } = new AbortController()
    await live.count("users", undefined, { signal })
    await live.selectFrom("users").select("id").count({ signal })
    expect(signals).toHaveLength(2)
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal)
  })

  it("needs a driver", async () => {
    await expect(db.count("users")).rejects.toThrow(MissingDriverError)
    await expect(db.selectFrom("users").select("id").count()).rejects.toThrow(MissingDriverError)
  })
})
