import { describe, expect, expectTypeOf, it } from "vitest"

import type { ExpressionNode, RawNode } from "../../src/ast/nodes.ts"
import { ASTWalker } from "../../src/ast/walker.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidArgumentError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import type { Expression } from "../../src/query/expression.ts"
import { scalar, val } from "../../src/query/expression.ts"
import { case_, coalesce } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, json, jsonb, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { findRawNodes } from "../../src/security.ts"
import { sumak } from "../../src/sumak.ts"
import { all, mssql, mysql, pg, sqlite } from "./template-fixture.ts"

const plain = (q: { sql: string; params: readonly unknown[] }) => ({ sql: q.sql, params: q.params })
const others = { mysql, sqlite, mssql }

describe("sql embeds any expression", () => {
  it("prints a function, an operator, a subquery and a CASE with the dialect's placeholders", () => {
    const build = (db: typeof pg) =>
      db
        .selectFrom("users")
        .select(({ users: u }) => ({
          x: sql`f(${"a"}, ${coalesce(u.age, 5)}, ${u.age.add(1)}, ${scalar(
            db
              .selectFrom("posts")
              .select("id")
              .where(({ posts }) => posts.title.eq("t")),
          )}, ${case_().when(u.age.gt(1), "y").else_("n").end()}, ${"z"})`,
        }))
        .where(() => sql<boolean>`true`)
        .toSQL()
    const params = ["a", 5, 1, "t", 1, "y", "n", "z"]
    expect(plain(build(pg))).toEqual({
      sql: 'SELECT f($1, COALESCE("users"."age", $2), ("users"."age" + $3), (SELECT "id" FROM "posts" WHERE ("title" = $4)), CASE WHEN ("users"."age" > $5) THEN $6 ELSE $7 END, $8) AS "x" FROM "users" WHERE true',
      params,
    })
    expect(plain(build(mysql as never))).toEqual({
      sql: "SELECT f(?, COALESCE(`users`.`age`, ?), (`users`.`age` + ?), (SELECT `id` FROM `posts` WHERE (`title` = ?)), CASE WHEN (`users`.`age` > ?) THEN ? ELSE ? END, ?) AS `x` FROM `users` WHERE true",
      params,
    })
    expect(plain(build(mssql as never)).sql).toContain(
      "f(@p0, COALESCE([users].[age], @p1), ([users].[age] + @p2)",
    )
  })

  it("embeds a predicate as a predicate, with the user's text around it", () => {
    for (const [name, expected] of Object.entries({
      pg: 'SELECT "id" FROM "users" WHERE ("users"."age" > $1) AND ("users"."active" = $2)',
      mssql: "SELECT [id] FROM [users] WHERE ([users].[age] > @p0) AND ([users].[active] = @p1)",
    })) {
      const db = all[name as "pg"]
      const q = db
        .selectFrom("users")
        .select("id")
        .where(({ users: u }) => sql<boolean>`${u.age.gt(3)} AND ${u.active.eq(true)}`)
        .toSQL()
      expect(q.sql).toBe(expected)
      expect(q.params).toEqual([3, true])
    }
  })

  it("renumbers nested templates, whatever their depth", () => {
    const inner = sql`b(${2}, ${val(3).add(4)})`
    const middle = sql`m(${"x"}, ${inner})`
    const q = pg.raw`SELECT ${1}, ${middle}, ${inner}, ${val(5).add(6)}`.toSQL()
    expect(q.sql).toBe("SELECT $1, m($2, b($3, ($4 + $5))), b($6, ($7 + $8)), ($9 + $10)")
    expect(q.params).toEqual([1, "x", 2, 3, 4, 2, 3, 4, 5, 6])
  })

  it("takes bigint and bytes, in sql and in db.raw", () => {
    const bytes = new Uint8Array([1, 2])
    expect(plain(pg.raw`SELECT ${10n}, ${bytes}, ${sql`x = ${3n}`}`.toSQL())).toEqual({
      sql: "SELECT $1, $2, x = $3",
      params: ["10", bytes, "3"],
    })
    expect(plain(sqlite.raw`SELECT ${bytes}`.toSQL())).toEqual({
      sql: "SELECT ?",
      params: [bytes],
    })
  })

  it("refuses undefined and functions, in the types and at run time", () => {
    // @ts-expect-error undefined is not a value
    expect(() => sql`${undefined}`).toThrow(InvalidArgumentError)
    // @ts-expect-error a function is not a value
    expect(() => sql`${() => 1}`).toThrow(InvalidArgumentError)
    // @ts-expect-error undefined is not a value
    expect(() => pg.raw`${undefined}`).toThrow(/cannot bind undefined; pass null/)
    // @ts-expect-error a function is not a value
    expect(() => pg.raw`${() => 1}`).toThrow(/cannot bind a function/)
  })

  it("refuses a plain object as a value", () => {
    // @ts-expect-error an object is not a value
    expect(() => pg.raw`SELECT ${{ a: 1 }}`.toSQL()).toThrow(/sql\.json/)
  })

  it("is visited by a walker and by findRawNodes", () => {
    const node =
      sql`f(${coalesce(sql.ref("a", "t"), 1)}, ${sql`${val(1).add(sql.unsafe("now()"))}`})`.node
    const seen: string[] = []
    class Spy extends ASTWalker {
      override visitExpression(n: ExpressionNode): ExpressionNode {
        seen.push(n.type)
        return super.visitExpression(n)
      }
    }
    new Spy().visitExpression(node)
    expect(seen).toContain("function_call")
    expect(seen).toContain("column_ref")
    expect(seen).toContain("binary_op")
    const query = pg
      .selectFrom("users")
      .select(() => ({ x: sql`f(${val(1).add(sql.unsafe("now()"))})` }))
    expect(findRawNodes(query.build()).some((r) => r.sql === "now()")).toBe(true)
  })

  it("does not share or change the nodes it embeds", () => {
    const call = coalesce(sql.ref("a", "t"), 1)
    const node = sql`${call}`.node as RawNode
    expect(node.exprs![0]).toBe(call.node)
    expect(Object.isFrozen(node)).toBe(true)
    expect(Object.isFrozen(node.exprs)).toBe(true)
  })

  it("maps the names of embedded columns and leaves sql.id as given", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        casing: "snake_case",
        tables: {
          app_users: { id: serial().primaryKey(), firstName: text(), loginCount: integer() },
        },
      }),
    })
    const q = db
      .selectFrom("app_users")
      .select(({ app_users: u }) => ({
        x: sql`f(${u.firstName}, ${coalesce(u.loginCount, 0)}, ${sql.id("firstName")})`,
      }))
      .toSQL()
    expect(q.sql).toBe(
      'SELECT f("app_users"."first_name", COALESCE("app_users"."login_count", $1), "firstName") AS "x" FROM "app_users"',
    )
  })

  it("numbers IN values after the parameters of the tested expression", () => {
    const q = mysql
      .selectFrom("users")
      .select("id")
      .where(({ users: u }) => u.age.add(9).in([1, 2]))
      .toSQL()
    expect(q.sql).toBe("SELECT `id` FROM `users` WHERE ((`age` + ?) IN (?, ?))")
    expect(q.params).toEqual([9, 1, 2])
  })
})

describe("sql.join", () => {
  it("joins with the separator, a comma when none is given", () => {
    const parts = [sql`a = ${1}`, sql`b = ${2}`]
    expect(plain(pg.raw`${sql.join(parts, sql` AND `)}`.toSQL())).toEqual({
      sql: "a = $1 AND b = $2",
      params: [1, 2],
    })
    expect(plain(mysql.raw`${sql.join(parts)}`.toSQL())).toEqual({
      sql: "a = ?, b = ?",
      params: [1, 2],
    })
  })

  it("keeps the parameters of a separator in order", () => {
    const q = pg.raw`${sql.join([val(1), val(2), val(3)], sql` || ${"-"} || `)}`.toSQL()
    expect(q.sql).toBe("$1 || $2 || $3 || $4 || $5")
    expect(q.params).toEqual([1, "-", 2, "-", 3])
  })

  it("never puts a string value into the SQL text", () => {
    const evil = "'; DROP TABLE users; --"
    // @ts-expect-error a string part would have to be SQL text
    expect(() => sql.join([evil])).toThrow(InvalidArgumentError)
    // @ts-expect-error a string separator would have to be SQL text
    expect(() => sql.join([val(1), val(2)], evil)).toThrow(InvalidArgumentError)
    for (const db of Object.values(all)) {
      const q = db.raw`${sql.join([val(evil), sql`${evil}`], sql`, `)}`.toSQL()
      expect(q.sql).not.toContain("DROP")
      expect(q.params).toEqual([evil, evil])
    }
  })

  it("refuses an empty list", () => {
    expect(() => sql.join([])).toThrow(/at least one expression/)
  })
})

describe("sql.id", () => {
  it("quotes one to three names for the dialect", () => {
    const text = (db: { raw: typeof pg.raw }) =>
      db.raw`${sql.id("users", "name")}, ${sql.id("a", "b", "c")}, ${sql.id("x")}`.toSQL().sql
    expect(text(pg)).toBe('"users"."name", "a"."b"."c", "x"')
    expect(text(mysql as never)).toBe("`users`.`name`, `a`.`b`.`c`, `x`")
    expect(text(mssql as never)).toBe("[users].[name], [a].[b].[c], [x]")
  })

  it("escapes the quote character", () => {
    expect(pg.raw`${sql.id('a"; DROP')}`.toSQL().sql).toBe('"a""; DROP"')
    expect(mysql.raw`${sql.id("a`b")}`.toSQL().sql).toBe("`a``b`")
    expect(mssql.raw`${sql.id("a]b")}`.toSQL().sql).toBe("[a]]b]")
  })

  it("refuses a name that is empty, has a NUL, or is not a string, and more than three", () => {
    expect(() => sql.id("")).toThrow(InvalidArgumentError)
    expect(() => sql.id("a\0b")).toThrow(InvalidArgumentError)
    expect(() => sql.id(1 as never)).toThrow(InvalidArgumentError)
    expect(() => sql.id(...(["a", "b", "c", "d"] as never as [string]))).toThrow(/one to three/)
    expect(() => sql.id(...([] as never as [string]))).toThrow(/one to three/)
  })
})

describe("sql.list, sql.json and sql.array", () => {
  it("prints a list with one parameter per value", () => {
    expect(plain(pg.raw`id IN ${sql.list([1, 2, 3])}`.toSQL())).toEqual({
      sql: "id IN ($1, $2, $3)",
      params: [1, 2, 3],
    })
    expect(plain(mysql.raw`id IN ${sql.list(["a", val(1).add(2)])}`.toSQL())).toEqual({
      sql: "id IN (?, (? + ?))",
      params: ["a", 1, 2],
    })
  })

  it("refuses an empty list", () => {
    expect(() => sql.list([])).toThrow("sql.list() needs at least one value")
  })

  it("binds JSON text, with a cast on PostgreSQL only", () => {
    const value = { a: "it's" }
    expect(plain(pg.raw`${sql.json(value)}`.toSQL())).toEqual({
      sql: "$1::jsonb",
      params: [JSON.stringify(value)],
    })
    for (const db of Object.values(others)) {
      const q = db.raw`${sql.json(value)}`.toSQL()
      expect(q.sql).toMatch(/^(\?|@p0)$/)
      expect(q.params).toEqual([JSON.stringify(value)])
    }
  })

  it("writes JSON to a json or text column without the cast, which would reorder its keys", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { docs: { id: integer().primaryKey(), raw: json(), bin: jsonb(), note: text() } },
      }),
    })
    const value = sql.json({ b: 1, a: 2 })
    const note = value as never
    expect(db.insertInto("docs").values({ id: 1, raw: value, bin: value, note }).toSQL().sql).toBe(
      'INSERT INTO "docs" ("id", "raw", "bin", "note") VALUES ($1, $2, $3::jsonb, $4)',
    )
    expect(db.update("docs").set({ raw: value, bin: value }).allRows().toSQL().sql).toBe(
      'UPDATE "docs" SET "raw" = $1, "bin" = $2::jsonb',
    )
    const same = db.selectFrom("docs").select("id")
    expect(same.where(({ docs }) => docs.note.eq(note)).toSQL().sql).toContain('("note" = $1)')
  })

  it("casts an array to the type it is given", () => {
    expect(plain(pg.raw`${sql.array(["a"], "text")}`.toSQL())).toEqual({
      sql: "$1::text[]",
      params: [["a"]],
    })
    expect(pg.raw`${sql.array(["a"])}`.toSQL().sql).toBe("$1")
    expect(() => sql.array(["a"], "text); DROP TABLE users")).toThrow()
    for (const db of Object.values(others)) {
      expect(() => db.raw`${sql.array(["a"], "text")}`.toSQL()).toThrow(
        UnsupportedDialectFeatureError,
      )
    }
  })

  it("types what it returns", () => {
    expectTypeOf(sql.array([1], "int4")).toEqualTypeOf<Expression<number[]>>()
    expectTypeOf(sql.json({ a: 1 })).toEqualTypeOf<Expression<{ a: number }>>()
  })
})
