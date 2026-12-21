import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/builder/ddl/db.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { count, max, tuple } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { boolean, integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

type AnyDb = any

const schema = defineSchema({
  tables: {
    emp: {
      id: integer().primaryKey(),
      name: text().notNull(),
      dept: text().notNull(),
      score: integer(),
      active: boolean(),
    },
    dept: { code: text().primaryKey(), name: text().notNull() },
  },
})

const dbs: Record<string, AnyDb> = {
  mysql: sumak({ dialect: mysqlDialect(), schema }),
  mariadb: sumak({ dialect: mysqlDialect({ flavor: "mariadb" }), schema }),
  sqlite: sumak({ dialect: sqliteDialect(), schema }),
  mssql: sumak({ dialect: mssqlDialect(), schema }),
}
const engines = Object.keys(dbs)

const expectSql = (build: (db: AnyDb) => AnyDb, expected: Record<string, string>) => {
  for (const [engine, text] of Object.entries(expected)) {
    expect(build(dbs[engine]).toSQL().sql, engine).toBe(text)
  }
}

const expectRefused = (build: (db: AnyDb) => AnyDb, message: string) => {
  for (const engine of engines) {
    const run = () => build(dbs[engine]).toSQL()
    expect(run, engine).toThrow(UnsupportedDialectFeatureError)
    expect(run, engine).toThrow(message)
    expect(run, engine).toThrow(`is not supported in ${engine}`)
  }
}

const top = (db: AnyDb) =>
  db.selectFrom("emp").select("id", "name").distinctOn("dept").orderBy("dept")

describe("DISTINCT ON as ROW_NUMBER() in a derived table", () => {
  it("puts NULL in the window where PostgreSQL does, descending", () => {
    const mysql =
      "SELECT `id`, `name` FROM (SELECT `id`, `name`, `dept` AS `sumak_o0`, `score` AS `sumak_o1`, ROW_NUMBER() OVER (PARTITION BY `dept` ORDER BY (`score` IS NULL) DESC, `score` DESC) AS `sumak_rn` FROM `emp`) AS `sumak_d` WHERE (`sumak_rn` = 1) ORDER BY `sumak_o0` ASC, `sumak_o1` DESC"
    expectSql((db) => top(db).orderBy("score", "DESC"), {
      mysql,
      mariadb: mysql,
      sqlite:
        'SELECT "id", "name" FROM (SELECT "id", "name", "dept" AS "sumak_o0", "score" AS "sumak_o1", ROW_NUMBER() OVER (PARTITION BY "dept" ORDER BY "score" DESC NULLS FIRST) AS "sumak_rn" FROM "emp") AS "sumak_d" WHERE ("sumak_rn" = 1) ORDER BY "sumak_o0" ASC, "sumak_o1" DESC',
      mssql:
        "SELECT [id], [name] FROM (SELECT [id], [name], [dept] AS [sumak_o0], [score] AS [sumak_o1], ROW_NUMBER() OVER (PARTITION BY [dept] ORDER BY CASE WHEN ([score] IS NULL) THEN 1 ELSE 0 END DESC, [score] DESC) AS [sumak_rn] FROM [emp]) AS [sumak_d] WHERE ([sumak_rn] = 1) ORDER BY [sumak_o0] ASC, [sumak_o1] DESC",
    })
  })

  it("puts NULL last when ascending", () => {
    expectSql((db) => top(db).orderBy("score"), {
      mysql:
        "SELECT `id`, `name` FROM (SELECT `id`, `name`, `dept` AS `sumak_o0`, `score` AS `sumak_o1`, ROW_NUMBER() OVER (PARTITION BY `dept` ORDER BY (`score` IS NULL) ASC, `score` ASC) AS `sumak_rn` FROM `emp`) AS `sumak_d` WHERE (`sumak_rn` = 1) ORDER BY `sumak_o0` ASC, `sumak_o1` ASC",
      sqlite:
        'SELECT "id", "name" FROM (SELECT "id", "name", "dept" AS "sumak_o0", "score" AS "sumak_o1", ROW_NUMBER() OVER (PARTITION BY "dept" ORDER BY "score" ASC NULLS LAST) AS "sumak_rn" FROM "emp") AS "sumak_d" WHERE ("sumak_rn" = 1) ORDER BY "sumak_o0" ASC, "sumak_o1" ASC',
    })
  })

  it("follows an explicit NULLS position in the window", () => {
    expect(dbs.sqlite && top(dbs.sqlite).orderBy("score", "DESC", "LAST").toSQL().sql).toContain(
      'OVER (PARTITION BY "dept" ORDER BY "score" DESC) AS "sumak_rn"',
    )
  })

  it("places NULL outside too when the order says where", () => {
    expect(top(dbs.mysql).orderBy("score", "DESC", "FIRST").toSQL().sql).toMatch(
      /ORDER BY `sumak_o0` ASC, `sumak_o1` IS NULL DESC, `sumak_o1` DESC$/,
    )
  })

  it("keeps the ties of a limit, which count the kept rows", () => {
    const from =
      'FROM (SELECT "id", "name", "dept" AS "sumak_o0", ROW_NUMBER() OVER (PARTITION BY "dept") AS "sumak_rn" FROM "emp") AS "sumak_d" WHERE ("sumak_rn" = 1)'
    const ranked = `SELECT "id", "name" FROM (SELECT "id", "name", RANK() OVER (ORDER BY "sumak_o0" ASC) AS "sumak_rank" ${from}) AS "sumak_d" WHERE ("sumak_rank" <= ?) ORDER BY "sumak_rank" ASC`
    expectSql((db) => top(db).limit(2, { withTies: true }), {
      sqlite: ranked,
      mysql: ranked.replaceAll('"', "`"),
      mariadb:
        `SELECT "id", "name" ${from} ORDER BY "sumak_o0" ASC FETCH FIRST ? ROWS WITH TIES`.replaceAll(
          '"',
          "`",
        ),
    })
    expect(top(dbs.mssql).limit(2, { withTies: true }).toSQL().sql).toMatch(
      /^SELECT TOP \(@p0\) WITH TIES \[id\], .+ ORDER BY \[sumak_o0\] ASC$/,
    )
  })

  it("needs no order beside the keys", () => {
    expectSql(top, {
      mysql:
        "SELECT `id`, `name` FROM (SELECT `id`, `name`, `dept` AS `sumak_o0`, ROW_NUMBER() OVER (PARTITION BY `dept`) AS `sumak_rn` FROM `emp`) AS `sumak_d` WHERE (`sumak_rn` = 1) ORDER BY `sumak_o0` ASC",
      mssql:
        "SELECT [id], [name] FROM (SELECT [id], [name], [dept] AS [sumak_o0], ROW_NUMBER() OVER (PARTITION BY [dept] ORDER BY (SELECT NULL) ASC) AS [sumak_rn] FROM [emp]) AS [sumak_d] WHERE ([sumak_rn] = 1) ORDER BY [sumak_o0] ASC",
    })
  })

  it("keeps WHERE inside, LIMIT and OFFSET outside, and binds in the order of the text", () => {
    const build = (db: AnyDb) =>
      db
        .selectFrom("emp")
        .select(({ emp }: AnyDb) => ({ next: emp.score.add(1) }))
        .where(({ emp }: AnyDb) => emp.name.neq("x"))
        .distinctOn("dept")
        .orderBy("dept")
        .orderBy(({ emp }: AnyDb) => emp.score.add(2).asc())
        .limit(5)
        .offset(10)
    const lite = build(dbs.sqlite).toSQL()
    expect(lite.sql).toBe(
      'SELECT "next" FROM (SELECT ("score" + ?) AS "next", "dept" AS "sumak_o0", ("score" + ?) AS "sumak_o1", ROW_NUMBER() OVER (PARTITION BY "dept" ORDER BY ("score" + ?) ASC NULLS LAST) AS "sumak_rn" FROM "emp" WHERE ("name" != ?)) AS "sumak_d" WHERE ("sumak_rn" = 1) ORDER BY "sumak_o0" ASC, "sumak_o1" ASC LIMIT ? OFFSET ?',
    )
    expect(lite.params).toEqual([1, 2, 2, "x", 5, 10])
    const server = build(dbs.mssql).toSQL()
    expect(server.sql).toContain(
      "ORDER BY [sumak_o0] ASC, [sumak_o1] ASC OFFSET @p5 ROWS FETCH NEXT @p6 ROWS ONLY",
    )
    expect(server.params).toEqual([1, 2, 2, 2, "x", 10, 5])
  })

  it("reads an output name as the output, and keeps GROUP BY and HAVING inside", () => {
    expectSql(
      (db) =>
        db
          .selectFrom("emp")
          .select(({ emp }: AnyDb) => ({ dept: emp.dept, name: emp.name, best: max(emp.score) }))
          .groupBy("dept", "name")
          .having(() => count().gt(1))
          .distinctOn("dept")
          .orderBy("dept")
          .orderBy("best", "DESC"),
      {
        sqlite:
          'SELECT "dept", "name", "best" FROM (SELECT "dept" AS "dept", "name" AS "name", MAX("score") AS "best", "dept" AS "sumak_o0", MAX("score") AS "sumak_o1", ROW_NUMBER() OVER (PARTITION BY "dept" ORDER BY MAX("score") DESC NULLS FIRST) AS "sumak_rn" FROM "emp" GROUP BY "dept", "name" HAVING (COUNT(*) > ?)) AS "sumak_d" WHERE ("sumak_rn" = 1) ORDER BY "sumak_o0" ASC, "sumak_o1" DESC',
      },
    )
  })

  it("prints the CTEs in front of the outer query", () => {
    expectSql(
      (db) =>
        db
          .with("e", db.selectFrom("emp").select("id", "dept"))
          .selectFrom("e")
          .select("id")
          .distinctOn("dept")
          .orderBy("dept"),
      {
        mssql:
          "WITH [e] AS (SELECT [id], [dept] FROM [emp]) SELECT [id] FROM (SELECT [id], [dept] AS [sumak_o0], ROW_NUMBER() OVER (PARTITION BY [dept] ORDER BY (SELECT NULL) ASC) AS [sumak_rn] FROM [e]) AS [sumak_d] WHERE ([sumak_rn] = 1) ORDER BY [sumak_o0] ASC",
      },
    )
  })

  it("matches a named key with the same column written through the scope", () => {
    const build = (db: AnyDb) =>
      db
        .selectFrom("emp")
        .innerJoin("dept", ({ emp, dept }: AnyDb) => dept.code.eq(emp.dept))
        .select("id")
        .distinctOn("code")
        .orderBy(({ dept, emp }: AnyDb) => [dept.code.asc(), emp.score.desc()])
    expect(build(dbs.sqlite).toSQL().sql).toContain('PARTITION BY "code" ORDER BY "emp"."score"')
  })

  it("drops the order of a subquery on SQL Server, and keeps it with a limit or for an INSERT", () => {
    const db = dbs.mssql
    expect(db.selectFrom(top(db).as("t")).select("id").toSQL().sql).toBe(
      "SELECT [id] FROM (SELECT [id], [name] FROM (SELECT [id], [name], [dept] AS [sumak_o0], ROW_NUMBER() OVER (PARTITION BY [dept] ORDER BY (SELECT NULL) ASC) AS [sumak_rn] FROM [emp]) AS [sumak_d] WHERE ([sumak_rn] = 1)) AS [t]",
    )
    expect(db.selectFrom(top(db).limit(3).as("t")).select("id").toSQL().sql).toContain(
      "(SELECT TOP (@p0) [id], [name] FROM (",
    )
    expect(db.selectFrom(top(db).limit(3).as("t")).select("id").toSQL().sql).toContain(
      "ORDER BY [sumak_o0] ASC) AS [t]",
    )
    expect(db.selectFrom(top(db).offset(0).as("t")).select("id").toSQL().sql).toContain(
      "ORDER BY [sumak_o0] ASC OFFSET @p0 ROWS) AS [t]",
    )
    const copy = db
      .selectFrom("emp")
      .select(({ emp }: AnyDb) => ({ code: emp.dept, name: emp.name }))
      .distinctOn("code")
      .orderBy("code")
    expect(db.insertInto("dept").fromSelect(["code", "name"], copy).toSQL().sql).toMatch(
      /ORDER BY \[sumak_o0\] ASC$/,
    )
  })

  it("prints a view on SQL Server without the order it would refuse", () => {
    const db = dbs.mssql
    const view = (query: AnyDb) =>
      compileDDL(db, ddl(db).createView("v").asSelect(query.build()).build()).sql
    expect(view(top(db))).toBe(
      "CREATE VIEW [v] AS SELECT [id], [name] FROM (SELECT [id], [name] FROM (SELECT [id], [name], [dept] AS [sumak_o0], ROW_NUMBER() OVER (PARTITION BY [dept] ORDER BY (SELECT NULL) ASC) AS [sumak_rn] FROM [emp]) AS [sumak_d] WHERE ([sumak_rn] = 1)) AS [sumak_v]",
    )
    const withCte = db
      .with("e", db.selectFrom("emp").select("id", "dept"))
      .selectFrom("e")
      .select("id")
      .distinctOn("dept")
      .orderBy("dept")
    expect(view(withCte)).toMatch(
      /^CREATE VIEW \[v\] AS WITH \[e\] AS \(.+\) SELECT \[id\] FROM \(/,
    )
    expect(view(withCte)).not.toContain("ORDER BY [sumak_o0]")
    expect(view(top(db).limit(3))).toMatch(/AS SELECT TOP \(3\) .+ ORDER BY \[sumak_o0\] ASC$/)
  })

  it("qualifies a key that MariaDB would read as an output alias", () => {
    const build = (db: AnyDb) =>
      db
        .selectFrom("emp")
        .select(({ emp }: AnyDb) => ({ id: emp.id, score: emp.name }))
        .distinctOn("dept")
        .orderBy("dept")
        .orderBy(({ emp }: AnyDb) => emp.score.add(0).asc())
    expect(build(dbs.mariadb).toSQL().sql).toContain(
      "ORDER BY ((`emp`.`score` + ?) IS NULL) ASC, (`emp`.`score` + ?) ASC)",
    )
    expect(build(dbs.mysql).toSQL().sql).toContain(
      "ORDER BY ((`score` + ?) IS NULL) ASC, (`score` + ?) ASC)",
    )
  })

  it("prints an empty distinctOn() as DISTINCT, as PostgreSQL does", () => {
    expect(dbs.mysql.selectFrom("emp").select("id").distinctOn().toSQL().sql).toBe(
      "SELECT DISTINCT `id` FROM `emp`",
    )
  })
})

describe("DISTINCT ON that has no equal form is refused", () => {
  it("with a tuple as a key", () => {
    expectRefused(
      (db) =>
        db
          .selectFrom("emp")
          .select("id")
          .distinctOn(({ emp }: AnyDb) => [tuple(emp.dept, emp.name)])
          .orderBy(({ emp }: AnyDb) => tuple(emp.dept, emp.name).asc()),
      "with a tuple as a key",
    )
  })

  const order = "without an orderBy() that starts with the distinctOn() keys"

  it("without an order, or with one that does not start with every key", () => {
    expectRefused((db) => db.selectFrom("emp").select("id").distinctOn("dept"), order)
    expectRefused(
      (db) => db.selectFrom("emp").select("id").distinctOn("dept").orderBy("score"),
      order,
    )
    expectRefused(
      (db) => db.selectFrom("emp").select("id").distinctOn("dept", "name").orderBy("dept"),
      order,
    )
    expectRefused(
      (db) =>
        db
          .selectFrom("emp")
          .select("id")
          .distinctOn("dept", "name")
          .orderBy("dept")
          .orderBy("score")
          .orderBy("name"),
      order,
    )
  })

  it("with *, an unnamed, a repeated or a reserved output", () => {
    const over = (db: AnyDb) => db.selectFrom("emp").distinctOn("dept").orderBy("dept")
    expectRefused(over, "with SELECT * (name the columns)")
    expectRefused((db) => over(db).selectAll(), "with SELECT * (name the columns)")
    expectRefused(
      (db) =>
        over(db)
          .select("id")
          .select(({ emp }: AnyDb) => ({ ID: emp.score })),
      'with two columns named "ID"',
    )
    for (const name of ["sumak_rn", "sumak_o3"]) {
      expectRefused(
        (db) => over(db).select(({ emp }: AnyDb) => ({ [name]: emp.id })),
        `with a column named "${name}"`,
      )
    }
    for (const engine of engines) {
      const node = over(dbs[engine]).select("id").build()
      const unnamed = {
        ...node,
        columns: [{ type: "cast", expr: node.columns[0], dataType: "integer" }],
      }
      expect(() => dbs[engine].compile(unnamed), engine).toThrow("with a column that has no name")
    }
  })

  it("with a lock or a set operation, on either side", () => {
    expectRefused((db) => top(db).lock({ mode: "update" }), "with a row lock")
    const names = (db: AnyDb) => db.selectFrom("emp").select("id", "name")
    expectRefused((db) => top(db).union(names(db)), "in a set operation")
    expectRefused((db) => names(db).union(top(db).limit(1)), "in a set operation")
  })

  it("with a key that may change when it is written twice", () => {
    const message = "with a key that is raw SQL, a subquery, a window function"
    expectRefused((db) => top(db).orderBy(() => sql`random()`), message)
    expectRefused(
      (db) =>
        db
          .selectFrom("emp")
          .select("id")
          .distinctOn(() => sql`lower(dept)`)
          .orderBy(() => sql`lower(dept)`),
      message,
    )
  })

  it("with a comparison as a key on SQL Server, where unknown and false are one value", () => {
    const build = (db: AnyDb) => top(db).orderBy(({ emp }: AnyDb) => emp.score.gt(1).desc())
    expect(() => build(dbs.mssql).toSQL()).toThrow("with a condition as a key")
    expect(build(dbs.sqlite).toSQL().sql).toContain('ORDER BY ("score" > ?) DESC NULLS FIRST')
    const onNull = (db: AnyDb) => top(db).orderBy(({ emp }: AnyDb) => emp.score.isNull().desc())
    expect(() => onNull(dbs.mssql).toSQL()).not.toThrow()
  })

  it("on MariaDB with several sources, when the key has the name of another output", () => {
    const build = (db: AnyDb) =>
      db
        .selectFrom("emp")
        .innerJoin("dept", ({ emp, dept }: AnyDb) => dept.code.eq(emp.dept))
        .select(({ emp }: AnyDb) => ({ SCORE: emp.id }))
        .distinctOn("score")
        .orderBy("score")
    expect(() => build(dbs.mariadb).toSQL()).toThrow('with a key that reads "score"')
    expect(() => build(dbs.mysql).toSQL()).not.toThrow()
  })
})
