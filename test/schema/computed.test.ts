import { describe, expect, expectTypeOf, it } from "vitest"

import { generateDDL } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import {
  InvalidQueryError,
  InvalidSchemaError,
  RawResultNotScopedError,
  RowScopeError,
  UnknownAliasError,
  UnknownColumnError,
} from "../../src/errors.ts"
import { dataMasking, multiTenant, relations, softDelete, withComputed } from "../../src/index.ts"
import type { Expression } from "../../src/index.ts"
import { diffSchemas } from "../../src/migrate.ts"
import { coalesce, concat, rollup, sum, upper } from "../../src/pg.ts"
import { val } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { customType, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const base = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      firstName: text().notNull(),
      lastName: text().notNull(),
      nick: text(),
      tenantId: integer(),
      deletedAt: text(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      price: integer().notNull(),
      tax: integer().notNull(),
    },
  },
  relations: ({ one, many }) => ({
    users: { posts: many("posts", { from: "id", to: "userId" }) },
    posts: { author: one("users", { from: "userId", to: "id" }) },
  }),
})

const schema = withComputed(base, {
  users: ({ users }) => ({
    fullName: concat(users.firstName, users.lastName),
    shout: upper(users.nick),
  }),
  posts: ({ posts }) => ({ total: sql<number>`${posts.price} + ${posts.tax}` }),
})

const db = sumak({ dialect: pgDialect(), schema })
const FULL = 'CONCAT("first_name", "last_name")'

function typeOnly(_check: () => void): void {}

describe("a field of withComputed()", () => {
  it("is selected, filtered and ordered by its expression", () => {
    const query = db
      .selectFrom("users")
      .select("id", "fullName")
      .where(({ users }) => users.fullName.eq("AdaLovelace"))
      .orderBy(({ users }) => users.fullName.desc())
    expect(query.toSQL()).toMatchObject({
      sql: `SELECT "id", ${FULL} AS "fullName" FROM "users" WHERE (${FULL} = $1) ORDER BY ${FULL} DESC`,
      params: ["AdaLovelace"],
    })
    expectTypeOf<(typeof query)["__row"]>().toEqualTypeOf<{ id: number; fullName: string }>()
  })

  it.each([
    [mysqlDialect(), "SELECT CONCAT(`first_name`, `last_name`) AS `fullName` FROM `users`"],
    [sqliteDialect(), 'SELECT CONCAT("first_name", "last_name") AS "fullName" FROM "users"'],
    [mssqlDialect(), "SELECT CONCAT([first_name], [last_name]) AS [fullName] FROM [users]"],
  ])("prints for every dialect", (dialect, expected) => {
    expect(sumak({ dialect, schema }).selectFrom("users").select("fullName").toSQL().sql).toBe(
      expected,
    )
  })

  it("is ordered and grouped by name: the output when it is selected, else the expression", () => {
    const users = () => db.selectFrom("users")
    expect(users().select("fullName").orderBy("fullName").toSQL().sql).toBe(
      `SELECT ${FULL} AS "fullName" FROM "users" ORDER BY "fullName" ASC`,
    )
    expect(users().select("id").orderBy("fullName", "DESC").toSQL().sql).toBe(
      `SELECT "id" FROM "users" ORDER BY ${FULL} DESC`,
    )
    expect(users().select("fullName").groupBy("fullName").toSQL().sql).toBe(
      `SELECT ${FULL} AS "fullName" FROM "users" GROUP BY "fullName"`,
    )
  })

  it("reads the alias the table has, and is nullable after an outer join", () => {
    const query = db
      .selectFrom("posts", "p")
      .leftJoin("users", "u", ({ p, u }) => u.id.eq(p.userId))
      .select("total", "fullName")
    expect(query.toSQL().sql).toBe(
      'SELECT ("p"."price" + "p"."tax") AS "total", CONCAT("u"."first_name", "u"."last_name") AS "fullName" ' +
        'FROM "posts" AS "p" LEFT JOIN "users" AS "u" ON ("u"."id" = "p"."user_id")',
    )
    expectTypeOf<(typeof query)["__row"]>().toEqualTypeOf<{
      total: number
      fullName: string | null
    }>()
  })

  it("keeps a template together between other operators", () => {
    const { sql: text } = db
      .selectFrom("posts")
      .select(({ posts }) => ({ twice: posts.total.mul(2) }))
      .toSQL()
    expect(text).toBe('SELECT (("posts"."price" + "posts"."tax") * $1) AS "twice" FROM "posts"')
  })

  it("is a key of whereEq()", () => {
    expect(
      db.selectFrom("users").select("id").whereEq({ fullName: "x", shout: null }).toSQL(),
    ).toMatchObject({
      sql: `SELECT "id" FROM "users" WHERE ((${FULL} = $1) AND (UPPER("nick") IS NULL))`,
      params: ["x"],
    })
  })

  it("is left out of selectAll(), selectAllExcept() and count()", () => {
    const all = db.selectFrom("posts").selectAll()
    expect(all.toSQL().sql).toBe(
      'SELECT "posts"."id", "posts"."user_id" AS "userId", "posts"."price", "posts"."tax" FROM "posts"',
    )
    expectTypeOf<(typeof all)["__row"]>().toEqualTypeOf<{
      id: number
      userId: number
      price: number
      tax: number
    }>()
    const some = db.selectFrom("posts").selectAllExcept("tax", "userId")
    expect(some.toSQL().sql).toBe('SELECT "id", "price" FROM "posts"')
    expectTypeOf<(typeof some)["__row"]>().toEqualTypeOf<{ id: number; price: number }>()
    expect(() =>
      // @ts-expect-error a computed field is not a column of the list
      db.selectFrom("posts").selectAllExcept("total"),
    ).toThrow(UnknownColumnError)
    expect(db.selectFrom("users").selectAll().toCountSQL().sql).toBe(
      'SELECT COUNT(*) AS "count" FROM (SELECT 1 AS "sumak_one" FROM "users") AS "sumak_count"',
    )
  })

  it("is an ordinary column of a derived table and of a CTE", () => {
    const named = db.selectFrom("users").select("id", "fullName")
    const outer = db.with("n", named).selectFrom("n").selectAll()
    expect(outer.toSQL().sql).toBe(
      `WITH "n" AS (SELECT "id", ${FULL} AS "fullName" FROM "users") SELECT * FROM "n"`,
    )
    expectTypeOf<(typeof outer)["__row"]>().toEqualTypeOf<{ id: number; fullName: string }>()
  })

  it("is read through a relation when it is named, and left out of `true`", () => {
    const named = db
      .selectFrom("posts")
      .select("id")
      .with({
        author: {
          select: ["fullName"],
          where: ({ author }) => author.fullName.neq("x"),
        },
      })
    const { sql: text } = named.toSQL()
    expect(text).toContain(
      '(SELECT CONCAT("first_name", "last_name") AS "fullName" FROM "users" AS "author" ' +
        'WHERE (("id" = "posts"."user_id") AND (CONCAT("first_name", "last_name") != $1)) LIMIT $2)',
    )
    expectTypeOf<(typeof named)["__row"]>().toEqualTypeOf<{
      id: number
      author: { fullName: string } | null
    }>()
    const whole = db.selectFrom("users").select("id").with({ posts: true })
    expect(whole.toSQL().sql).not.toContain("+")
    expectTypeOf<(typeof whole)["__row"]["posts"][number]>().toEqualTypeOf<{
      id: number
      userId: number
      price: number
      tax: number
    }>()
  })

  it("can be used by a view, by a later field and next to the other parts of a schema", () => {
    const later = withComputed(schema, {
      users: ({ users }) => ({ loud: upper(users.fullName) }),
    }).views(({ db: root }) => ({ names: root.selectFrom("users").select("id", "loud") }))
    const on = sumak({ dialect: pgDialect(), schema: later })
    expect(on.selectFrom("users").select("loud").toSQL().sql).toBe(
      `SELECT UPPER(${FULL}) AS "loud" FROM "users"`,
    )
    expect(on.selectFrom("names").selectAll().toSQL().sql).toBe('SELECT * FROM "names"')
    expect(generateDDL(on)).not.toContainEqual(expect.objectContaining({ sql: /loud integer/ }))
  })

  it("does not change the schema it was given", () => {
    expect(() =>
      sumak({ dialect: pgDialect(), schema: base })
        .selectFrom("users")
        // @ts-expect-error the first schema has no such field
        .select("fullName"),
    ).toThrow(UnknownColumnError)
  })
})

describe("a computed field in the rest of a query", () => {
  const low = withComputed(base, { users: ({ users }) => ({ low: upper(users.nick) }) })
  const on = sumak({ dialect: pgDialect(), schema: low })
  const field = () => on.selectFrom("users").select("low")
  const LOW = 'SELECT UPPER("nick") AS "low" FROM "users"'

  it.each([
    [
      "DISTINCT",
      () => field().distinct().orderBy("low"),
      'SELECT DISTINCT UPPER("nick") AS "low" FROM "users" ORDER BY "low" ASC',
    ],
    ["a set operation", () => field().union(field()), `${LOW} UNION ${LOW}`],
    [
      "a CTE",
      () => on.with("c", field()).selectFrom("c").select("low"),
      `WITH "c" AS (${LOW}) SELECT "low" FROM "c"`,
    ],
    [
      "a derived table",
      () => on.selectFrom(field().as("d")).select("low"),
      `SELECT "low" FROM (${LOW}) AS "d"`,
    ],
  ])("%s", (_name, query, sql) => {
    expect(query().toSQL().sql).toBe(sql)
  })

  it("groups by its name, which SQL Server takes as the expression only", () => {
    const grouped = (dialect: ReturnType<typeof mssqlDialect> | ReturnType<typeof mysqlDialect>) =>
      sumak({ dialect: dialect as ReturnType<typeof mssqlDialect>, schema: low })
        .selectFrom("users")
        .select("low")
        .groupBy("low")
        .toSQL().sql
    expect(grouped(mssqlDialect())).toBe(
      "SELECT UPPER([nick]) AS [low] FROM [users] GROUP BY UPPER([nick])",
    )
    expect(grouped(mysqlDialect())).toBe(
      "SELECT UPPER(`nick`) AS `low` FROM `users` GROUP BY `low`",
    )
  })

  it("is made anew for every statement, also of one shape", () => {
    let year = 2025
    const aged = withComputed(base, { users: ({ users }) => ({ age: users.id.add(++year) }) })
    const db = sumak({ dialect: pgDialect(), schema: aged })
    const read = () => db.selectFrom("users").select("age").toSQL()
    const [first, second] = [read(), read()]
    expect(first.sql).toBe('SELECT ("id" + $1) AS "age" FROM "users"')
    expect(second.sql).toBe(first.sql)
    expect(second.params[0]).toBe((first.params[0] as number) + 1)
  })

  it("is in the callback of a relation filter", () => {
    const query = db.selectFrom("users").select("id")
    const { sql: text, params } = query
      .where(({ users }) =>
        relations(schema).users.posts.exists(users, ({ posts }) => {
          expectTypeOf(posts.total).toEqualTypeOf<Expression<number>>()
          return posts.total.gt(5)
        }),
      )
      .toSQL()
    expect(text).toContain('("posts_1"."price" + "posts_1"."tax") > $1')
    expect(params).toEqual([5])
  })
})

describe("a computed field that binds a value in GROUP BY", () => {
  const joined = withComputed(base, {
    users: ({ users }) => ({ both: concat(users.firstName, " ", users.lastName) }),
  })
  const on = (dialect: Dialect) =>
    sumak({ dialect: dialect as ReturnType<typeof pgDialect>, schema: joined })
  const PG = 'CONCAT("first_name", $1::text, "last_name")'
  const LITE = 'CONCAT("first_name", ?, "last_name")'
  const MY = "CONCAT(`first_name`, ?, `last_name`)"
  const MS = "CONCAT([first_name], @p0, [last_name])"

  it.each([
    ["pg", pgDialect(), `SELECT ${PG} AS "both" FROM "users" GROUP BY `, '"both"', PG, 1],
    [
      "sqlite",
      sqliteDialect(),
      `SELECT ${LITE} AS "both" FROM "users" GROUP BY `,
      '"both"',
      LITE,
      2,
    ],
    [
      "mysql",
      mysqlDialect(),
      `SELECT ${MY} AS \`both\` FROM \`users\` GROUP BY `,
      "`both`",
      "1",
      1,
    ],
    ["mssql", mssqlDialect(), `SELECT ${MS} AS [both] FROM [users] GROUP BY `, MS, MS, 1],
  ] as const)("%s, in either order", (_name, dialect, head, after, before, count) => {
    const db = on(dialect)
    const late = db.selectFrom("users").select("both").groupBy("both")
    expect(late.toSQL().sql).toBe(head + after)
    expect(late.toSQL().params).toEqual([" "])
    const early = db.selectFrom("users").groupBy("both").select("both")
    expect(early.toSQL().sql).toBe(head + before)
    expect(early.toSQL().params).toEqual(Array.from({ length: count }, () => " "))
  })

  it("binds the value once for every copy on PostgreSQL and SQL Server", () => {
    const query = (db: ReturnType<typeof on>) =>
      db
        .selectFrom("users")
        .select("both")
        .select(({ users }) => ({ loud: upper(users.both) }))
        .groupBy("both")
        .having(({ users }) => users.both.neq("x"))
        .orderBy(({ users }) => users.both.desc())
        .toSQL()
    const pg = query(on(pgDialect()))
    expect(pg.sql).toBe(
      `SELECT ${PG} AS "both", UPPER(${PG}) AS "loud" FROM "users" GROUP BY "both" HAVING (${PG} != $2) ORDER BY ${PG} DESC`,
    )
    expect(pg.params).toEqual([" ", "x"])
    const mssql = query(on(mssqlDialect()))
    expect(mssql.sql).toBe(
      `SELECT ${MS} AS [both], UPPER(${MS}) AS [loud] FROM [users] GROUP BY ${MS} HAVING (${MS} != @p1) ORDER BY ${MS} DESC`,
    )
    expect(mssql.params).toEqual([" ", "x"])
    const mysql = query(on(mysqlDialect()))
    expect(mysql.sql).toBe(
      `SELECT ${MY} AS \`both\`, UPPER(MAX(${MY})) AS \`loud\` FROM \`users\` GROUP BY \`both\` HAVING (MAX(${MY}) != ?) ORDER BY 1 DESC`,
    )
    expect(mysql.params).toEqual([" ", " ", " ", "x"])
  })

  it("is read by HAVING on MySQL, also when it binds no value", () => {
    const query = sumak({
      dialect: mysqlDialect() as unknown as ReturnType<typeof pgDialect>,
      schema: withComputed(base, { users: ({ users }) => ({ low: upper(users.nick) }) }),
    })
      .selectFrom("users")
      .select("low")
      .groupBy("low")
      .having(({ users }) => users.low.neq("x"))
    expect(query.toSQL().sql).toBe(
      "SELECT UPPER(`nick`) AS `low` FROM `users` GROUP BY `low` HAVING (MAX(UPPER(`nick`)) != ?)",
    )
  })

  it("leaves an aggregate alone whose name is that of a grouped column on MySQL", () => {
    const query = sumak({ dialect: mysqlDialect(), schema: base })
      .selectFrom("posts")
      .select(({ posts }) => ({ tax: coalesce(sum(posts.tax), 0) }))
      .groupBy(({ posts }) => [posts.tax])
      .having(({ posts }) => coalesce(sum(posts.tax), 0).gt(5))
    expect(query.toSQL().sql).toBe(
      "SELECT COALESCE(SUM(`tax`), ?) AS `tax` FROM `posts` GROUP BY `tax` HAVING (COALESCE(SUM(`tax`), ?) > ?)",
    )
  })

  it("does not take two values for one when their class keeps them private", () => {
    class Money {
      readonly #cents: number
      constructor(cents: number) {
        this.#cents = cents
      }
      cents(): number {
        return this.#cents
      }
    }
    const money = customType<{ data: Money }>({
      dataType: "integer",
      codec: {
        name: "money",
        encode: (value) => value.cents(),
        decode: (value) => new Money(Number(value)),
      },
    })
    const priced = defineSchema({
      tables: { items: { id: serial().primaryKey(), cost: money().notNull() } },
    })
    const query = sumak({ dialect: pgDialect(), schema: priced })
      .selectFrom("items")
      .select(({ items }) => ({ dear: items.cost.gt(new Money(1)) }))
      .groupBy(({ items }) => [items.cost.gt(new Money(2))])
    expect(query.toSQL().params).toEqual([1, 2])
  })

  it("is refused in a ROLLUP of MySQL when it is used again", () => {
    const query = on(mysqlDialect())
      .selectFrom("users")
      .select(({ users }) => ({ loud: upper(users.both) }))
      .groupBy(({ users }) => rollup(users.both))
    expect(() => query.toSQL()).toThrow(/ROLLUP of an expression that binds a value.*\.as\(\)/)
  })

  it("orders DISTINCT rows when orderBy() comes before select()", () => {
    const query = (dialect: Dialect) =>
      on(dialect).selectFrom("users").orderBy("both").select("both").distinct().toSQL()
    expect(query(pgDialect())).toMatchObject({
      sql: `SELECT DISTINCT ${PG} AS "both" FROM "users" ORDER BY ${PG} ASC`,
      params: [" "],
    })
    expect(query(mssqlDialect())).toMatchObject({
      sql: `SELECT DISTINCT ${MS} AS [both] FROM [users] ORDER BY ${MS} ASC`,
      params: [" "],
    })
    expect(query(mysqlDialect())).toMatchObject({
      sql: `SELECT DISTINCT ${MY} AS \`both\` FROM \`users\` ORDER BY 1 ASC`,
      params: [" "],
    })
    const first = on(pgDialect()).selectFrom("users").distinctOn("both").orderBy("both")
    expect(first.select("both").toSQL()).toMatchObject({
      sql: `SELECT DISTINCT ON (${PG}) ${PG} AS "both" FROM "users" ORDER BY ${PG} ASC`,
      params: [" "],
    })
  })

  it("binds the values of an sql template once too", () => {
    const templated = withComputed(base, {
      users: ({ users }) => ({ swapped: sql<string>`replace(${users.firstName}, ${"a"}, ${"b"})` }),
    })
    const { sql: text, params } = sumak({ dialect: pgDialect(), schema: templated })
      .selectFrom("users")
      .groupBy("swapped")
      .select("swapped")
      .toSQL()
    const call = '(replace("users"."first_name", $1, $2))'
    expect(text).toBe(`SELECT ${call} AS "swapped" FROM "users" GROUP BY ${call}`)
    expect(params).toEqual(["a", "b"])
  })

  it("keeps values that differ apart", () => {
    const { sql: text, params } = on(pgDialect())
      .selectFrom("users")
      .select(({ users }) => ({ dashed: concat(users.firstName, "-", users.lastName) }))
      .groupBy("both", "firstName", "lastName")
      .toSQL()
    expect(text).toContain('GROUP BY CONCAT("first_name", $2::text, "last_name")')
    expect(params).toEqual(["-", " "])
  })

  it("is one parameter of a compiled query and of its debug text", () => {
    const query = on(pgDialect()).selectFrom("users").groupBy("both").select("both")
    expect(query.toCompiled()({}).params).toEqual([" "])
    expect(query.toDebugSQL().match(/' '/g)).toHaveLength(2)
  })

  it("is refused on SQL Server when it reads no column", () => {
    const fixed = withComputed(base, { users: () => ({ kind: val("person") }) })
    const query = sumak({ dialect: mssqlDialect(), schema: fixed })
      .selectFrom("users")
      .select("kind")
      .groupBy("kind")
    expect(() => query.toSQL()).toThrow(/leave it out of groupBy\(\)/)
  })
})

describe("what the database and the writes see of it", () => {
  it("is nothing for DDL and migrations", () => {
    expect(generateDDL(db)).toEqual(generateDDL(sumak({ dialect: pgDialect(), schema: base })))
    expect(diffSchemas(base, schema)).toEqual([])
  })

  it("is refused by insert and update", () => {
    const row = { userId: 1, price: 1, tax: 1, total: 2 }
    expect(() => db.insertInto("posts").values(row)).toThrow(UnknownColumnError)
    typeOnly(() => {
      db.insertInto("posts").values({
        userId: 1,
        price: 1,
        tax: 1,
        // @ts-expect-error no write takes a computed field
        total: 2,
      })
    })
    expect(() =>
      db.update("posts").set({
        // @ts-expect-error no write takes a computed field
        total: 2,
      }),
    ).toThrow(UnknownColumnError)
  })
})

describe("plugins and a computed field", () => {
  const rows = (row: Record<string, unknown>) =>
    mockDriver("pg", { query: async () => [{ ...row }], execute: async () => ({ affected: 0 }) })

  it("keeps a masked column masked", async () => {
    const masked = withComputed(base, {
      users: ({ users }) => ({ given: users.firstName, whole: concat(users.firstName, "!") }),
    })
    const on = (row: Record<string, unknown>) =>
      sumak({
        dialect: pgDialect(),
        schema: masked,
        driver: rows(row),
        plugins: [dataMasking({ rules: [{ column: "firstName", mask: "partial" }] })],
      }).selectFrom("users")
    expect(await on({ given: "Augusta" }).select("given").many()).toEqual([{ given: "Au***" }])
    await expect(on({ whole: "Augusta!" }).select("whole").many()).rejects.toThrow(
      RawResultNotScopedError,
    )
  })

  it("reads the filtered rows of a scoped table in every join", () => {
    const on = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [
        multiTenant({ tables: ["users"], column: "tenantId", tenantId: () => 7 }),
        softDelete({ tables: ["users"], column: "deletedAt" }),
      ],
    })
    expect(on.selectFrom("users").select("fullName").toSQL()).toMatchObject({
      sql: `SELECT ${FULL} AS "fullName" FROM "users" WHERE (("tenant_id" = $1) AND ("deleted_at" IS NULL))`,
      params: [7],
    })
    const joined = on
      .selectFrom("posts")
      .rightJoin("users", ({ posts, users }) => posts.userId.eq(users.id))
      .select("fullName")
      .toSQL()
    expect(joined.params).toEqual([7])
    expect(joined.sql).toBe(
      'SELECT CONCAT("users"."firstName", "users"."lastName") AS "fullName" FROM "posts" ' +
        'RIGHT JOIN (SELECT "users"."id", "users"."first_name" AS "firstName", "users"."last_name" AS "lastName", ' +
        '"users"."nick", "users"."tenant_id" AS "tenantId", "users"."deleted_at" AS "deletedAt" FROM "users" ' +
        'WHERE (("users"."tenant_id" = $1) AND ("deleted_at" IS NULL))) AS "users" ON ("posts"."user_id" = "users"."id")',
    )
    const none = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [multiTenant({ tables: ["users"], column: "tenantId", tenantId: () => undefined })],
    })
    expect(() => none.selectFrom("users").select("fullName").toSQL()).toThrow(RowScopeError)
  })
})

describe("a mistake in withComputed() throws", () => {
  const fails = (define: object) => () => withComputed(schema, define as never)

  it.each([
    ["a table the schema lacks", { nope: () => ({}) }, /"nope" is not a table/],
    ["a value that is not a callback", { users: {} }, /takes a callback/],
    ["a missing return", { users: () => undefined }, /is a return missing/],
    ["a value that is not an expression", { users: () => ({ x: 1 }) }, /"users.x" is not an expr/],
    ["the name of a column", { users: () => ({ nick: sql`1` }) }, /has the name of a column/],
    ["the name of a relation", { users: () => ({ posts: sql`1` }) }, /has the name of a relation/],
    ["a name used twice", { users: () => ({ fullName: sql`1` }) }, /is defined twice/],
  ])("%s", (_name, define, message) => {
    expect(fails(define)).toThrow(InvalidSchemaError)
    expect(fails(define)).toThrow(message)
  })

  it("a column or a table out of reach", () => {
    expect(fails({ users: ({ users }: any) => ({ x: users.firstNam }) })).toThrow(
      /Did you mean "firstName"/,
    )
    expect(fails({ users: ({ posts }: any) => ({ x: posts.id }) })).toThrow(UnknownAliasError)
  })

  it("a schema defineSchema() did not make", () => {
    expect(() => withComputed({ ...schema } as typeof schema, {})).toThrow(InvalidSchemaError)
  })

  it("a bare name two tables have", () => {
    const twice = withComputed(base, {
      users: ({ users }) => ({ label: upper(users.nick) }),
      posts: () => ({ label: sql<string>`'post'` }),
    })
    const joined = sumak({ dialect: pgDialect(), schema: twice })
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
    expect(() => joined.select("label" as never)).toThrow(InvalidQueryError)
    typeOnly(() => {
      // @ts-expect-error both tables have the field
      joined.select("label")
    })
  })
})
