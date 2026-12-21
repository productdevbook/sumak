import { describe, expect, expectTypeOf, it } from "vitest"

import { UnknownColumnError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import {
  column,
  defineSchema,
  exists,
  integer,
  jsonb,
  serial,
  sql,
  sumak,
} from "../../src/index.ts"
import * as mssqlEntry from "../../src/mssql.ts"
import * as mysqlEntry from "../../src/mysql.ts"
import {
  generateSeries,
  jsonElements,
  jsonEntries,
  pgDialect,
  stringSplit,
  unnest,
} from "../../src/pg.ts"
import * as sqliteEntry from "../../src/sqlite.ts"
import { mockDriver } from "../helpers/driver.ts"
import { mariadb, mssql, mysql, pg, schema, sqlite } from "./from-fixture.ts"
import type { Row } from "./from-fixture.ts"

const sqliteJson = (ref: string, type: string) =>
  `CASE ${type} WHEN 'text' THEN json_quote(${ref}) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE ${ref} END`
const mssqlJson = (ref: string, type: string) =>
  `CASE ${type} WHEN 1 THEN CONCAT(N'"', STRING_ESCAPE(${ref}, 'json'), N'"') ELSE ${ref} END`

describe("generateSeries()", () => {
  it("is a table with the named column on PostgreSQL and SQL Server 2022", () => {
    const source = generateSeries(1, 10).as("d", ["n"])
    const query = pg.selectFrom(source).select("n")
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ n: number }>()
    expect(query.toSQL()).toEqual({
      sql: 'SELECT "n" FROM generate_series(CAST($1 AS int4), CAST($2 AS int4)) AS "d"("n")',
      params: [1, 10],
    })
    expect(mssql.selectFrom(source).select("n").toSQL()).toMatchObject({
      sql: "SELECT [n] FROM (SELECT value AS [n] FROM GENERATE_SERIES(@p0, @p1)) AS [d]",
      params: [1, 10],
    })
  })

  it("counts down only with a negative step", () => {
    const source = generateSeries(10, 1).as("d", ["n"])
    expect(mssql.selectFrom(source).select("n").toSQL().sql).toBe(
      "SELECT [n] FROM (SELECT value AS [n] FROM GENERATE_SERIES(@p0, @p1, 1)) AS [d]",
    )
    expect(
      mssql
        .selectFrom(generateSeries(10, 1, -3).as("d", ["n"]))
        .select("n")
        .toSQL(),
    ).toMatchObject({
      sql: "SELECT [n] FROM (SELECT value AS [n] FROM GENERATE_SERIES(@p0, @p1, @p2)) AS [d]",
      params: [10, 1, -3],
    })
  })

  it("uses 64-bit integers when a bound needs them", () => {
    const source = generateSeries(1, 9_999_999_999).as("d", ["n"])
    expect(pg.selectFrom(source).select("n").toSQL().sql).toBe(
      'SELECT "n" FROM generate_series(CAST($1 AS int8), CAST($2 AS int8)) AS "d"("n")',
    )
    expect(mssql.selectFrom(source).select("n").toSQL().sql).toBe(
      "SELECT [n] FROM (SELECT value AS [n] FROM GENERATE_SERIES(CAST(@p0 AS bigint), CAST(@p1 AS bigint))) AS [d]",
    )
    expect(
      mssql
        .selectFrom("orders")
        .crossJoinLateral(({ orders }) =>
          mssqlEntry.generateSeries(orders.total, 9_999_999_999).as("d", ["n"]),
        )
        .select("n")
        .toSQL().sql,
    ).toBe(
      "SELECT [n] FROM [orders] CROSS APPLY (SELECT value AS [n] FROM GENERATE_SERIES(CAST([orders].[total] AS bigint), CAST(@p0 AS bigint), CAST(1 AS bigint))) AS [d]",
    )
  })

  it("is joined, and takes a column of a table to its left", () => {
    const query = pg
      .selectFrom("orders")
      .crossJoinLateral(({ orders }) => generateSeries(1, orders.total).as("line", ["n"]))
      .innerJoin("users", ({ users, orders }) => users.id.eq(orders.userId))
      .select("total", "n", "name")
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ total: number; n: number; name: string }>()
    expect(query.toSQL().sql).toBe(
      'SELECT "total", "n", "name" FROM "orders" CROSS JOIN LATERAL generate_series(CAST($1 AS int4), "orders"."total") AS "line"("n") INNER JOIN "users" ON ("users"."id" = "orders"."userId")',
    )
    expect(
      mssql
        .selectFrom("orders")
        .crossJoinLateral(({ orders }) =>
          mssqlEntry.generateSeries(1, orders.total).as("line", ["n"]),
        )
        .select("n")
        .toSQL().sql,
    ).toBe(
      "SELECT [n] FROM [orders] CROSS APPLY (SELECT value AS [n] FROM GENERATE_SERIES(@p0, [orders].[total], 1)) AS [line]",
    )
  })

  it("stays a value in a select list, on PostgreSQL only", () => {
    expect(pg.selectFrom("users").select(generateSeries(1, 3).as("n")).toSQL().sql).toBe(
      'SELECT generate_series(CAST($1 AS int4), CAST($2 AS int4)) AS "n" FROM "users"',
    )
    expect(() =>
      mssql.selectFrom("users").select(mssqlEntry.generateSeries(1, 3).as("n")).toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
    for (const db of [mysql, mariadb, sqlite] as unknown as (typeof pg)[]) {
      expect(() => db.selectFrom("users").select(generateSeries(1, 3).as("n")).toSQL()).toThrow(
        "generateSeries() is not supported in",
      )
    }
  })

  it("is refused by name where it does not exist", () => {
    const source = generateSeries(1, 2).as("d", ["n"])
    expect(() => mysql.selectFrom(source).select("n").toSQL()).toThrow(
      "generateSeries() is not supported in mysql 8.4. Count the rows with withRecursive().",
    )
    expect(() => mariadb.selectFrom(source).select("n").toSQL()).toThrow(
      "generateSeries() is not supported in mariadb 10.11.",
    )
    expect(() => sqlite.selectFrom(source).select("n").toSQL()).toThrow(
      "generateSeries() is not supported in sqlite 3.45.",
    )
    const old = sumak({ dialect: mssqlEntry.mssqlDialect(), schema })
    expect(() => old.selectFrom(source).select("n").toSQL()).toThrow(
      "generateSeries() needs SQL Server 2022 or later",
    )
  })

  it("refuses bounds that are not whole numbers, a step of 0 and wrong column lists", () => {
    expect(() => generateSeries(1.5, 2)).toThrow("start is a whole number, got 1.5")
    expect(() => generateSeries(1, Number.NaN)).toThrow("stop is a whole number, got NaN")
    expect(() => generateSeries(1, 2, 0)).toThrow("step cannot be 0")
    expect(() => generateSeries(1, 2).as("d", [] as never)).toThrow("takes one column name")
    expect(() => generateSeries(1, 2).as("d", [""])).toThrow("takes one column name")
  })
})

describe("unnest()", () => {
  it("casts a plain array to the type of its elements", () => {
    const from = (values: unknown[]) =>
      pg
        .selectFrom(unnest(values as string[]).as("t", ["v"]))
        .select("v")
        .toSQL().sql
    const cast = (type: string) => `SELECT "v" FROM unnest(CAST($1 AS ${type}[])) AS "t"("v")`
    expect(from(["a"])).toBe(cast("text"))
    expect(from([])).toBe(cast("text"))
    expect(from([1, null])).toBe(cast("int4"))
    expect(from([1, 9_999_999_999])).toBe(cast("int8"))
    expect(from([1, 1.5])).toBe(cast("float8"))
    expect(from([1n])).toBe(cast("int8"))
    expect(from([true])).toBe(cast("boolean"))
    expect(from([new Date(0)])).toBe(cast("timestamptz"))
    expect(from([1, "a"])).toBe('SELECT "v" FROM unnest($1) AS "t"("v")')
  })

  it("keeps the type that sql.array() names", () => {
    const query = pg.selectFrom(unnest(sql.array(["a"], "uuid")).as("t", ["v"])).select("v")
    expect(query.toSQL().sql).toBe('SELECT "v" FROM unnest($1::uuid[]) AS "t"("v")')
  })

  it("numbers the elements with withOrdinality()", () => {
    const query = pg
      .selectFrom(unnest(["a", "b"]).withOrdinality().as("t", ["v", "n"]))
      .select("v", "n")
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ v: string; n: number }>()
    expect(query.toSQL()).toEqual({
      sql: 'SELECT "v", "n" FROM unnest(CAST($1 AS text[])) WITH ORDINALITY AS "t"("v", "n")',
      params: [["a", "b"]],
    })
    expect(() => unnest([1]).withOrdinality().as("t", ["v", "v"])).toThrow(
      "takes 2 different column names",
    )
  })

  it("is refused by name outside PostgreSQL", () => {
    const source = unnest([1]).as("t", ["v"])
    for (const [db, name] of [
      [mysql, "mysql 8.4"],
      [mariadb, "mariadb 10.11"],
      [sqlite, "sqlite 3.45"],
      [mssql, "mssql 2022"],
    ] as const) {
      expect(() => (db as unknown as typeof pg).selectFrom(source).select("v").toSQL()).toThrow(
        `is not supported in ${name}`,
      )
    }
  })
})

describe("jsonElements()", () => {
  const elements = (type: "integer" | "number" | "text" | "json") => ({
    pg: pg
      .selectFrom("users")
      .crossJoinLateral(({ users }) => jsonElements(users.tags, { type }).as("e"))
      .select(({ e }) => ({ v: e.value }))
      .toSQL().sql,
    mysql: mysql
      .selectFrom("users")
      .crossJoinLateral(({ users }) => mysqlEntry.jsonElements(users.tags, { type }).as("e"))
      .select(({ e }) => ({ v: e.value }))
      .toSQL().sql,
    sqlite: sqlite
      .selectFrom("users")
      .crossJoinLateral(({ users }) => sqliteEntry.jsonElements(users.tags, { type }).as("e"))
      .select(({ e }) => ({ v: e.value }))
      .toSQL().sql,
    mssql: mssql
      .selectFrom("users")
      .crossJoinLateral(({ users }) => mssqlEntry.jsonElements(users.tags, { type }).as("e"))
      .select(({ e }) => ({ v: e.value }))
      .toSQL().sql,
  })

  it("reads integers", () => {
    expect(elements("integer")).toEqual({
      pg: 'SELECT CAST("e"."value" AS int4) AS "v" FROM "users" CROSS JOIN LATERAL jsonb_array_elements_text(CAST("users"."tags" AS jsonb)) AS "e"("value")',
      mysql:
        "SELECT `e`.`value` AS `v` FROM `users` CROSS JOIN JSON_TABLE(`users`.`tags`, '$[*]' COLUMNS (value INT PATH '$')) AS `e`",
      sqlite: 'SELECT "e"."value" AS "v" FROM "users" CROSS JOIN json_each("users"."tags") AS "e"',
      mssql:
        "SELECT [e].[value] AS [v] FROM [users] CROSS APPLY OPENJSON([users].[tags]) WITH (value int '$') AS [e]",
    })
  })

  it("reads numbers", () => {
    expect(elements("number")).toEqual({
      pg: 'SELECT CAST("e"."value" AS float8) AS "v" FROM "users" CROSS JOIN LATERAL jsonb_array_elements_text(CAST("users"."tags" AS jsonb)) AS "e"("value")',
      mysql:
        "SELECT `e`.`value` AS `v` FROM `users` CROSS JOIN JSON_TABLE(`users`.`tags`, '$[*]' COLUMNS (value DOUBLE PATH '$')) AS `e`",
      sqlite: 'SELECT "e"."value" AS "v" FROM "users" CROSS JOIN json_each("users"."tags") AS "e"',
      mssql:
        "SELECT [e].[value] AS [v] FROM [users] CROSS APPLY OPENJSON([users].[tags]) WITH (value float '$') AS [e]",
    })
  })

  it("reads text", () => {
    expect(elements("text")).toEqual({
      pg: 'SELECT "e"."value" AS "v" FROM "users" CROSS JOIN LATERAL jsonb_array_elements_text(CAST("users"."tags" AS jsonb)) AS "e"("value")',
      mysql:
        "SELECT `e`.`value` AS `v` FROM `users` CROSS JOIN JSON_TABLE(`users`.`tags`, '$[*]' COLUMNS (value LONGTEXT PATH '$')) AS `e`",
      sqlite:
        'SELECT CAST("e"."value" AS TEXT) AS "v" FROM "users" CROSS JOIN json_each("users"."tags") AS "e"',
      mssql:
        "SELECT [e].[value] AS [v] FROM [users] CROSS APPLY OPENJSON([users].[tags]) WITH (value nvarchar(max) '$') AS [e]",
    })
  })

  it("reads JSON", () => {
    expect(elements("json")).toEqual({
      pg: 'SELECT "e"."value" AS "v" FROM "users" CROSS JOIN LATERAL jsonb_array_elements(CAST("users"."tags" AS jsonb)) AS "e"("value")',
      mysql:
        "SELECT `e`.`value` AS `v` FROM `users` CROSS JOIN JSON_TABLE(`users`.`tags`, '$[*]' COLUMNS (value JSON PATH '$')) AS `e`",
      sqlite: `SELECT ${sqliteJson('"e"."value"', '"e"."type"')} AS "v" FROM "users" CROSS JOIN json_each("users"."tags") AS "e"`,
      mssql: `SELECT ${mssqlJson("[e].[value]", "[e].[type]")} AS [v] FROM [users] CROSS APPLY OPENJSON([users].[tags]) AS [e]`,
    })
  })

  it("binds a plain array as one JSON parameter", () => {
    const source = jsonElements([3, 5], { type: "integer" }).as("e")
    expect(pg.selectFrom(source).select("value").toSQL()).toEqual({
      sql: 'SELECT CAST("value" AS int4) AS "value" FROM jsonb_array_elements_text(CAST($1 AS jsonb)) AS "e"("value")',
      params: ["[3,5]"],
    })
    expect(sqlite.selectFrom(source).select("value").toSQL()).toEqual({
      sql: 'SELECT "value" FROM json_each(?) AS "e"',
      params: ["[3,5]"],
    })
  })

  it("types value from the type option and the column", () => {
    const query = pg
      .selectFrom("users")
      .crossJoinLateral(({ users }) => jsonElements(users.tags, { type: "text" }).as("t"))
      .crossJoinLateral(({ users }) => jsonElements(users.scores, { type: "integer" }).as("s"))
      .leftJoinLateral(({ users }) => jsonElements(users.tags, { type: "json" }).as("j"))
      .crossJoinLateral(({ users }) => jsonElements(users.data, { type: "text" }).as("d"))
      .select(({ t, s, j, d }) => ({ t: t.value, s: s.value, j: j.value, d: d.value }))
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
      t: string
      s: number | null
      j: string | null
      d: string | null
    }>()
  })

  it("refuses a missing or unknown type", () => {
    expect(() => jsonElements([1], {} as never)).toThrow('needs a type: "integer", "number"')
    expect(() => jsonElements([1], { type: "int) --" as never })).toThrow("needs a type")
    // @ts-expect-error type is required
    expect(() => jsonElements([1])).toThrow("needs a type")
  })

  it("a left join needs no condition and keeps the row", () => {
    const left = (db: typeof pg) =>
      db
        .selectFrom("users")
        .leftJoinLateral(({ users }) => jsonElements(users.tags, { type: "text" }).as("t"))
        .select(({ users }) => ({ id: users.id }))
        .toSQL().sql
    expect(left(pg)).toContain(
      'LEFT JOIN LATERAL jsonb_array_elements_text(CAST("users"."tags" AS jsonb)) AS "t"("value") ON TRUE',
    )
    expect(left(mysql as never)).toContain(
      "LEFT JOIN JSON_TABLE(`users`.`tags`, '$[*]' COLUMNS (value LONGTEXT PATH '$')) AS `t` ON TRUE",
    )
    expect(left(mariadb as never)).toContain("LEFT JOIN JSON_TABLE(")
    expect(left(sqlite as never)).toContain('LEFT JOIN json_each("users"."tags") AS "t" ON TRUE')
    expect(left(mssql as never)).toContain(
      "OUTER APPLY OPENJSON([users].[tags]) WITH (value nvarchar(max) '$') AS [t]",
    )
  })

  it("a condition filters inside APPLY on SQL Server, which has no ON there", () => {
    const query = mssql
      .selectFrom("users")
      .leftJoinLateral(
        ({ users }) => jsonElements(users.tags, { type: "integer" }).as("t"),
        ({ t }) => t.value.gt(3),
      )
      .select(({ t }) => ({ v: t.value }))
    expect(query.toSQL()).toMatchObject({
      sql: "SELECT [t].[value] AS [v] FROM [users] OUTER APPLY (SELECT * FROM OPENJSON([users].[tags]) WITH (value int '$') AS [t] WHERE ([t].[value] > @p0)) AS [t]",
      params: [3],
    })
    expect(
      mssql
        .selectFrom("users")
        .innerJoinLateral(
          ({ users }) => jsonElements(users.tags, { type: "integer" }).as("t"),
          () => sql<boolean>`true`,
        )
        .select(({ t }) => ({ v: t.value }))
        .toSQL().sql,
    ).toBe(
      "SELECT [t].[value] AS [v] FROM [users] CROSS APPLY OPENJSON([users].[tags]) WITH (value int '$') AS [t]",
    )
  })

  it("converts the value inside an expression embedded in a sql template", () => {
    const query = sqlite
      .selectFrom(sqliteEntry.jsonElements(["a"], { type: "text" }).as("t"))
      .select(({ t }) => ({ hit: sql<boolean>`${t.value.eq("a")} IS TRUE` }))
    expect(query.toSQL().sql).toBe(
      'SELECT (CAST("t"."value" AS TEXT) = ?) IS TRUE AS "hit" FROM json_each(?) AS "t"',
    )
  })

  it("refuses a column the function does not return", () => {
    const source = jsonElements([1], { type: "integer" }).as("e")
    // @ts-expect-error the table has no column "key"
    expect(() => pg.selectFrom(source).select("key")).toThrow(UnknownColumnError)
    // @ts-expect-error the table has no column "key"
    expect(() => pg.selectFrom(source).select(({ e }) => ({ k: e.key }))).toThrow(
      UnknownColumnError,
    )
  })

  it("a lateral subquery is still refused on MariaDB and SQLite", () => {
    for (const db of [mariadb, sqlite] as unknown as (typeof pg)[]) {
      expect(() =>
        db
          .selectFrom("users")
          .crossJoinLateral(({ users }) =>
            db
              .selectFrom("orders")
              .select("total")
              .where(({ orders }) => orders.userId.eq(users.id))
              .as("o"),
          )
          .select("total")
          .toSQL(),
      ).toThrow(UnsupportedDialectFeatureError)
    }
  })

  it("converts the value wherever it is read", () => {
    const query = sqlite
      .selectFrom("users")
      .crossJoinLateral(({ users }) =>
        sqliteEntry.jsonElements(users.tags, { type: "text" }).as("t"),
      )
      .select(({ t }) => ({ v: t.value, up: sql<string>`upper(${t.value})` }))
      .where(({ t }) => t.value.neq("x"))
      .groupBy(({ t }) => t.value)
      .orderBy(({ t }) => t.value.desc())
    const v = 'CAST("t"."value" AS TEXT)'
    expect(query.toSQL().sql).toBe(
      `SELECT ${v} AS "v", upper(${v}) AS "up" FROM "users" CROSS JOIN json_each("users"."tags") AS "t" WHERE (${v} != ?) GROUP BY ${v} ORDER BY ${v} DESC`,
    )
    expect(
      sqlite
        .selectFrom(sqliteEntry.jsonElements(["a"], { type: "text" }).as("t"))
        .select(() => ({ v: column<string>("value", "t") }))
        .toSQL().sql,
    ).toBe('SELECT CAST("value" AS TEXT) AS "v" FROM json_each(?) AS "t"')
  })

  it("orders by the selected value", () => {
    const source = jsonElements([1], { type: "integer" }).as("t")
    expect(pg.selectFrom(source).select("value").orderBy("value").toSQL().sql).toBe(
      'SELECT CAST("value" AS int4) AS "value" FROM jsonb_array_elements_text(CAST($1 AS jsonb)) AS "t"("value") ORDER BY "value" ASC',
    )
    expect(
      pg
        .selectFrom(source)
        .select(({ t }) => ({ v: t.value }))
        .orderBy("value")
        .toSQL().sql,
    ).toContain('ORDER BY CAST("value" AS int4) ASC')
  })

  it("lists the columns for select *", () => {
    const source = jsonElements([1], { type: "json" }).as("t")
    const v = sqliteJson('"t"."value"', '"t"."type"')
    expect(sqlite.selectFrom(source).toSQL().sql).toBe(
      `SELECT ${v} AS "value" FROM json_each(?) AS "t"`,
    )
    expect(sqlite.selectFrom(source).selectAll().toSQL().sql).toBe(
      `SELECT ${v} AS "value" FROM json_each(?) AS "t"`,
    )
    expect(sqlite.selectFrom("orders").crossJoin(source).selectAll().toSQL().sql).toBe(
      `SELECT "orders"."id", "orders"."userId", "orders"."total", ${v} AS "value" FROM "orders" CROSS JOIN json_each(?) AS "t"`,
    )
  })

  it("qualifies a bare column that json_each has too", () => {
    const query = sqlite
      .selectFrom("users")
      .crossJoinLateral(({ users }) =>
        sqliteEntry.jsonElements(users.tags, { type: "integer" }).as("t"),
      )
      .select("name", "value")
      .groupBy("id")
      .orderBy("id")
    expect(query.toSQL().sql).toBe(
      'SELECT "name", "t"."value" FROM "users" CROSS JOIN json_each("users"."tags") AS "t" GROUP BY "users"."id" ORDER BY "users"."id" ASC',
    )
  })

  it("orders by a selected column with the alias of its table", () => {
    const from = () =>
      sqlite
        .selectFrom("users")
        .crossJoinLateral(({ users }) =>
          sqliteEntry.jsonElements(users.tags, { type: "text" }).as("t"),
        )
    expect(from().select("id", "value").orderBy("id").toSQL().sql).toBe(
      'SELECT "users"."id", CAST("t"."value" AS TEXT) AS "value" FROM "users" CROSS JOIN json_each("users"."tags") AS "t" ORDER BY "users"."id" ASC',
    )
    expect(from().select("id", "value").orderBy("value").toSQL().sql).toMatch(
      /ORDER BY "value" ASC$/,
    )
  })

  it("parses the JSON elements MariaDB sends as text", async () => {
    const db = sumak({
      dialect: mysqlEntry.mysqlDialect({ flavor: "mariadb" }),
      schema,
      driver: mockDriver("mysql", {
        async query() {
          return ["1", '"a"', "null", '{"b":[1]}'].map((value) => ({ value }))
        },
        async execute() {
          return { affected: 0 }
        },
      }),
    })
    const rows = (type: "json" | "text") =>
      db
        .selectFrom(mysqlEntry.jsonElements([1], { type }).as("e"))
        .select("value")
        .many()
    expect(await rows("json")).toEqual([
      { value: 1 },
      { value: "a" },
      { value: null },
      { value: { b: [1] } },
    ])
    expect((await rows("text"))[1]).toEqual({ value: '"a"' })
  })

  it("parses a MariaDB element once when the other side of a UNION is a JSON aggregate", async () => {
    const db = sumak({
      dialect: mysqlEntry.mysqlDialect({ flavor: "mariadb" }),
      schema,
      driver: mockDriver("mysql", {
        async query() {
          return ['"1"', "[1,2]"].map((value) => ({ value, sumak_packet: 1024 }))
        },
        async execute() {
          return { affected: 0 }
        },
      }),
    })
    const aggregate = db
      .selectFrom("users")
      .select(({ users }) => ({ value: mysqlEntry.jsonAgg(users.id) }))
    const rows = await db
      .selectFrom(mysqlEntry.jsonElements([1], { type: "json" }).as("e"))
      .select("value")
      .unionAll(aggregate as never)
      .many()
    expect(rows).toEqual([{ value: "1" }, { value: [1, 2] }])
  })

  it("an output alias in ORDER BY stays the output", () => {
    const query = sqlite
      .selectFrom("users")
      .crossJoinLateral(({ users }) =>
        sqliteEntry.jsonElements(users.tags, { type: "integer" }).as("t"),
      )
      .select(({ users }) => ({ id: users.name }))
      .orderBy("id")
    expect(query.toSQL().sql).toMatch(/ORDER BY "id" ASC$/)
  })

  it("is read in a correlated subquery and in a derived table", () => {
    expect(
      sqlite
        .selectFrom("users")
        .select("id")
        .where(({ users }) =>
          exists(
            sqlite
              .selectFrom(sqliteEntry.jsonElements(users.tags, { type: "text" }).as("t"))
              .select("value")
              .where(({ t }) => t.value.eq("x")),
          ),
        )
        .toSQL().sql,
    ).toBe(
      'SELECT "id" FROM "users" WHERE (EXISTS (SELECT CAST("value" AS TEXT) AS "value" FROM json_each("users"."tags") AS "t" WHERE (CAST("value" AS TEXT) = ?)))',
    )
    const inner = pg
      .selectFrom(jsonElements([1], { type: "integer" }).as("t"))
      .select("value")
      .as("q")
    expect(pg.selectFrom(inner).select("value").toSQL().sql).toBe(
      'SELECT "value" FROM (SELECT CAST("value" AS int4) AS "value" FROM jsonb_array_elements_text(CAST($1 AS jsonb)) AS "t"("value")) AS "q"',
    )
  })

  it("the elements of one source are the argument of the next", () => {
    const query = mssql
      .selectFrom(mssqlEntry.jsonElements([[1]], { type: "json" }).as("a"))
      .crossJoinLateral(({ a }) => mssqlEntry.jsonElements(a.value, { type: "integer" }).as("b"))
      .select(({ b }) => ({ n: b.value }))
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ n: number }>()
    expect(query.toSQL().sql).toBe(
      `SELECT [b].[value] AS [n] FROM OPENJSON(@p0) AS [a] CROSS APPLY OPENJSON(${mssqlJson("[a].[value]", "[a].[type]")}) WITH (value int '$') AS [b]`,
    )
  })

  it("prints the database name of the column it reads", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        casing: "snake_case",
        tables: {
          people: {
            id: serial().primaryKey(),
            petNames: jsonb<string[]>().notNull(),
            teamId: integer(),
          },
        },
      }),
    })
    expect(
      db
        .selectFrom("people")
        .crossJoinLateral(({ people }) => jsonElements(people.petNames, { type: "text" }).as("p"))
        .select("teamId", "value")
        .toSQL().sql,
    ).toBe(
      'SELECT "team_id" AS "teamId", "p"."value" FROM "people" CROSS JOIN LATERAL jsonb_array_elements_text(CAST("people"."pet_names" AS jsonb)) AS "p"("value")',
    )
  })
})

describe("a table function as a source of UPDATE and DELETE", () => {
  const ids = () => jsonElements([1, 2], { type: "integer" }).as("e")
  const update = (db: typeof pg) =>
    db
      .update("orders")
      .from(ids())
      .set(({ e }) => ({ total: e.value }))
      .where(({ orders, e }) => orders.id.eq(e.value))
      .toSQL()
  const remove = (db: typeof pg) =>
    db
      .deleteFrom("orders")
      .using(ids())
      .where(({ orders, e }) => orders.id.eq(e.value))
      .toSQL()

  it("UPDATE reads it on every dialect", () => {
    expect(update(pg)).toEqual({
      sql: 'UPDATE "orders" SET "total" = CAST("e"."value" AS int4) FROM jsonb_array_elements_text(CAST($1 AS jsonb)) AS "e"("value") WHERE ("orders"."id" = CAST("e"."value" AS int4))',
      params: ["[1,2]"],
    })
    expect(update(mysql as never).sql).toBe(
      "UPDATE `orders` CROSS JOIN JSON_TABLE(?, '$[*]' COLUMNS (value INT PATH '$')) AS `e` SET `orders`.`total` = `e`.`value` WHERE (`orders`.`id` = `e`.`value`)",
    )
    expect(update(sqlite as never).sql).toBe(
      'UPDATE "orders" SET "total" = "e"."value" FROM json_each(?) AS "e" WHERE ("orders"."id" = "e"."value")',
    )
    expect(update(mssql as never).sql).toBe(
      "UPDATE [orders] SET [total] = [e].[value] FROM OPENJSON(@p0) WITH (value int '$') AS [e] WHERE ([orders].[id] = [e].[value])",
    )
  })

  it("DELETE reads it on PostgreSQL and SQLite", () => {
    expect(remove(pg).sql).toBe(
      'DELETE FROM "orders" USING jsonb_array_elements_text(CAST($1 AS jsonb)) AS "e"("value") WHERE ("orders"."id" = CAST("e"."value" AS int4))',
    )
    expect(remove(sqlite as never).sql).toBe(
      'DELETE FROM "orders" WHERE EXISTS (SELECT 1 FROM json_each(?) AS "e" WHERE ("orders"."id" = "e"."value"))',
    )
  })
})

describe("jsonEntries()", () => {
  it("returns key and value, and is refused on MySQL and MariaDB", () => {
    const source = jsonEntries({ a: 1, b: 2 }).as("e")
    const query = pg.selectFrom(source).select("key", "value")
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ key: string; value: number }>()
    expect(query.toSQL()).toEqual({
      sql: 'SELECT "key", "value" FROM jsonb_each(CAST($1 AS jsonb)) AS "e"("key", "value")',
      params: ['{"a":1,"b":2}'],
    })
    expect(sqlite.selectFrom(source).select("key", "value").toSQL().sql).toBe(
      `SELECT "key", ${sqliteJson('"value"', '"type"')} AS "value" FROM json_each(?) AS "e"`,
    )
    expect(mssql.selectFrom(source).select("key", "value").toSQL().sql).toBe(
      `SELECT [key], ${mssqlJson("[value]", "[type]")} AS [value] FROM OPENJSON(@p0) AS [e]`,
    )
    expect(() => mysql.selectFrom(source).select("key").toSQL()).toThrow(
      "jsonEntries() is not supported in mysql 8.4.",
    )
    expect(() => mariadb.selectFrom(source).select("key").toSQL()).toThrow(
      "jsonEntries() is not supported in mariadb 10.11.",
    )
  })
})

describe("stringSplit()", () => {
  it("prints string_to_table and STRING_SPLIT", () => {
    const query = pg
      .selectFrom("users")
      .crossJoinLateral(({ users }) => stringSplit(users.list, ", ").as("s"))
      .select("name", "value")
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ name: string; value: string }>()
    expect(query.toSQL()).toEqual({
      sql: 'SELECT "name", "value" FROM "users" CROSS JOIN LATERAL string_to_table("users"."list", $1) AS "s"("value")',
      params: [", "],
    })
    expect(
      mssql.selectFrom(mssqlEntry.stringSplit("a,b", ",").as("s")).select("value").toSQL(),
    ).toMatchObject({
      sql: "SELECT [value] FROM STRING_SPLIT(@p0, @p1) AS [s]",
      params: ["a,b", ","],
    })
  })

  it("refuses an empty separator, a long one on SQL Server, and the other dialects", () => {
    expect(() => stringSplit("a", "")).toThrow("a separator that is not empty")
    const long = stringSplit("a", "--").as("s")
    expect(() => mssql.selectFrom(long).select("value").toSQL()).toThrow(
      "a separator of one character on SQL Server",
    )
    for (const [db, name] of [
      [mysql, "mysql 8.4"],
      [mariadb, "mariadb 10.11"],
      [sqlite, "sqlite 3.45"],
    ] as const) {
      expect(() => (db as unknown as typeof pg).selectFrom(long).select("value").toSQL()).toThrow(
        `stringSplit() is not supported in ${name}`,
      )
    }
  })
})

describe("the dialect entries", () => {
  it("export the functions their database has", () => {
    const names = ["generateSeries", "jsonElements", "jsonEntries", "stringSplit", "unnest"]
    const has = (entry: object) => names.filter((n) => n in entry)
    expect(has(mssqlEntry)).toEqual([
      "generateSeries",
      "jsonElements",
      "jsonEntries",
      "stringSplit",
    ])
    expect(has(sqliteEntry)).toEqual(["jsonElements", "jsonEntries"])
    expect(has(mysqlEntry)).toEqual(["jsonElements"])
  })

  it("a table function is no MERGE source", () => {
    expect(() =>
      pg.mergeInto("users").using(unnest([1]).as("t", ["v"]) as never, (() => null) as never),
    ).toThrow("USING a table function is not supported")
  })
})
