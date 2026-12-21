import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { val } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { customType } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { all, mssql, mysql, pg, schema, sqlite } from "./template-fixture.ts"

const row = {
  name: "O'Br\\ien",
  age: -5,
  active: true,
  at: new Date(0),
  blob: new Uint8Array([10, 255]),
  big: 9007199254740993n,
  mood: null,
}
const values = (db: { insertInto: typeof pg.insertInto }) => {
  const text = db.insertInto("users").values(row).toDebugSQL()
  return text.slice(text.indexOf("VALUES ") + 7)
}

describe("toDebugSQL", () => {
  it("writes each value as a literal of the dialect", () => {
    expect(values(pg)).toBe(
      "('O''Br\\ien', -5, TRUE, '1970-01-01T00:00:00.000Z', '\\x0aff'::bytea, 9007199254740993, NULL)",
    )
    expect(values(mysql as never)).toBe(
      "('O''Br\\\\ien', -5, TRUE, '1970-01-01 00:00:00.000', X'0aff', 9007199254740993, NULL)",
    )
    expect(values(sqlite as never)).toBe(
      "('O''Br\\ien', -5, TRUE, '1970-01-01T00:00:00.000Z', X'0aff', 9007199254740993, NULL)",
    )
    expect(values(mssql as never)).toBe(
      "(N'O''Br\\ien', -5, 1, CAST('1970-01-01T00:00:00.000' AS datetime2), 0x0aff, 9007199254740993, NULL)",
    )
  })

  it("writes arrays and JSON", () => {
    const text = pg.insertInto("users").values({ name: "a", tags: ['b"c'], data: { k: "it's" } })
    expect(text.toDebugSQL()).toContain(`VALUES ('a', '{"b\\"c"}', '{"k":"it''s"}')`)
    expect(pg.raw`${sql.array(["a", "b"], "text")}, ${sql.array([], "int4")}`.toDebugSQL()).toBe(
      "ARRAY['a', 'b']::text[], '{}'::int4[]",
    )
    expect(pg.raw`${sql.json([1])}`.toDebugSQL()).toBe("'[1]'::jsonb")
  })

  it("writes a boolean the way its column encodes it", () => {
    const flag = customType<{ data: boolean }>({
      dataType: "char(1)",
      codec: { name: "flag", encode: (v) => (v ? "Y" : "N"), decode: (v) => v === "Y" },
    })
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { t: { on: flag() } } }),
    })
    expect(db.insertInto("t").values({ on: false }).toDebugSQL()).toBe(
      `INSERT INTO "t" ("on") VALUES ('N')`,
    )
  })

  it("keeps a negative number apart from its cast", () => {
    expect(pg.select(() => ({ n: val(-3) })).toDebugSQL()).toBe('SELECT (-3)::int4 AS "n"')
  })

  it("keeps a string that looks like a placeholder", () => {
    expect(pg.raw`SELECT ${"$1 ? @p0 :x"}`.toDebugSQL()).toBe("SELECT '$1 ? @p0 :x'")
  })

  it("names an unfilled placeholder", () => {
    const q = pg
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(placeholder("id")))
    expect(q.toDebugSQL()).toContain('("id" = :id)')
  })

  it("is on every builder", () => {
    const where = ({ users }: any) => users.id.eq(1)
    expect(pg.selectFrom("users").select("id").where(where).toDebugSQL()).toBe(
      'SELECT "id" FROM "users" WHERE ("id" = 1)',
    )
    expect(pg.update("users").set({ age: 2 }).where(where).toDebugSQL()).toBe(
      'UPDATE "users" SET "age" = 2 WHERE ("id" = 1)',
    )
    expect(pg.deleteFrom("users").where(where).toDebugSQL()).toBe(
      'DELETE FROM "users" WHERE ("id" = 1)',
    )
    expect(pg.selectFrom("users").select("id").where(where).explain().toDebugSQL()).toBe(
      'EXPLAIN SELECT "id" FROM "users" WHERE ("id" = 1)',
    )
    expect(
      pg
        .mergeInto("users")
        .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
        .whenMatched()
        .update({ age: 3 })
        .toDebugSQL(),
    ).toContain('UPDATE SET "age" = 3')
  })

  it("leaves no placeholder on any dialect", () => {
    for (const db of Object.values(all) as (typeof pg)[]) {
      const text = db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.name.in(["a", "b"]))
        .limit(3)
        .toDebugSQL()
      expect(text).not.toMatch(/\$\d|\?|@p\d/)
    }
  })

  it("never reaches the driver, a query hook or the next compile", async () => {
    const sent: { sql: string; params: readonly unknown[] }[] = []
    const record: Driver = mockDriver("pg", {
      connection: "single",
      async query(text, params) {
        sent.push({ sql: text, params })
        return []
      },
      async execute(text, params) {
        sent.push({ sql: text, params })
        return { affected: 1 }
      },
    })
    const db = sumak({ dialect: pgDialect(), schema, driver: record })
    const seen: string[] = []
    db.hook("query:after", (ctx) => {
      seen.push(ctx.query.sql)
    })
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq("secret"))
    q.toDebugSQL()
    expect(seen).toEqual([])
    await q.many()
    await db
      .update("users")
      .set({ name: "secret" })
      .where(({ users }) => users.id.eq(1))
      .exec()
    await db.raw`SELECT ${"secret"}`.many()
    expect(sent).toHaveLength(3)
    for (const { sql: text, params } of sent) {
      expect(text).not.toContain("secret")
      expect(params).toContain("secret")
    }
    expect((q.toSQL as (o: unknown) => { sql: string })({ inline: true }).sql).not.toContain(
      "secret",
    )
  })

  it("is not stopped by the parameter limit", () => {
    const db = sumak({ dialect: mysqlDialect(), schema, maxParameters: 2 })
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.in([1, 2, 3]))
    expect(() => q.toSQL()).toThrow()
    expect(q.toDebugSQL()).toContain("IN (1, 2, 3)")
  })
})
