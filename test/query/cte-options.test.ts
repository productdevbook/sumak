import { describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import {
  ConflictingClausesError,
  InvalidArgumentError,
  InvalidQueryError,
  UnknownColumnError,
  UnsupportedDialectFeatureError,
} from "../../src/errors.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mariadb, mssql, mysql, pg, sqlite } from "./from-fixture.ts"
import type { Row } from "./from-fixture.ts"

const cte = (db: typeof pg) =>
  db.selectFrom("orders").select(({ orders }) => ({ id: orders.id, n: orders.total }))

describe("with() options", () => {
  it("prints the column list and MATERIALIZED on PostgreSQL and SQLite", () => {
    const expected =
      'WITH "t" ("id", "n") AS MATERIALIZED (SELECT "id" AS "id", "total" AS "n" FROM "orders") SELECT "n" FROM "t"'
    for (const db of [pg, sqlite as never as typeof pg]) {
      expect(
        db
          .with("t", cte(db), { materialized: true, columns: ["id", "n"] })
          .selectFrom("t")
          .select("n")
          .toSQL().sql,
      ).toBe(expected)
      expect(
        db.with("t", cte(db), { materialized: false }).selectFrom("t").select("n").toSQL().sql,
      ).toContain('WITH "t" AS NOT MATERIALIZED (SELECT')
    }
  })

  it("the builder method takes the same options", () => {
    expect(
      pg
        .selectFrom("users")
        .with("t", cte(pg), { materialized: true, columns: ["id", "n"] })
        .innerJoin("t", ({ t, users }) => t.id.eq(users.id))
        .select("n")
        .toSQL().sql,
    ).toMatch(/^WITH "t" \("id", "n"\) AS MATERIALIZED \(/)
  })

  it("prints the column list on every dialect", () => {
    const sql = (db: typeof pg) =>
      db
        .with("t", cte(db), { columns: ["id", "n"] })
        .selectFrom("t")
        .select("n")
        .toSQL().sql
    expect(sql(mysql as never)).toMatch(/^WITH `t` \(`id`, `n`\) AS \(SELECT/)
    expect(sql(mariadb as never)).toMatch(/^WITH `t` \(`id`, `n`\) AS \(SELECT/)
    expect(sql(mssql as never)).toMatch(/^WITH \[t\] \(\[id\], \[n\]\) AS \(SELECT/)
  })

  it("MySQL, MariaDB and SQL Server refuse the hint", () => {
    for (const db of [mysql, mariadb, mssql] as unknown as (typeof pg)[]) {
      for (const materialized of [true, false]) {
        expect(() =>
          db
            .with("t", db.selectFrom("orders").select("id"), { materialized })
            .selectFrom("t")
            .select("id")
            .toSQL(),
        ).toThrow(UnsupportedDialectFeatureError)
      }
    }
  })

  it("the column list names what the query returns, in its order", () => {
    expect(() => pg.with("t", cte(pg), { columns: ["n", "id"] })).toThrow(
      'with("t"): columns is [n, id] but the query returns [id, n]',
    )
    expect(() => pg.with("t", cte(pg), { columns: ["id"] })).toThrow(InvalidQueryError)
    // @ts-expect-error the query returns no column "x"
    expect(() => pg.with("t", cte(pg), { columns: ["id", "x"] })).toThrow(InvalidQueryError)
    expect(() =>
      pg.with("t", pg.selectFrom("orders").selectAll(), { columns: ["id", "userId", "total"] }),
    ).toThrow("not select *")
  })

  it("two operands may define one name only with the same options", () => {
    const side = (materialized: boolean) =>
      pg.with("t", cte(pg), { materialized }).selectFrom("t").select("n")
    expect(
      side(true)
        .union(side(true))
        .toSQL()
        .sql.match(/MATERIALIZED/g),
    ).toHaveLength(1)
    expect(() => side(true).union(side(false)).toSQL()).toThrow(ConflictingClausesError)
  })

  it("two operands may not define one name with different column lists", () => {
    const side = () => pg.with("t", cte(pg)).selectFrom("t").select("n")
    const node = side().union(side()).build()
    const ctes = node.ctes.map((c) => ({ ...c, columns: ["id", "n"] }))
    expect(() => pg.compile({ ...node, ctes })).toThrow(ConflictingClausesError)
  })
})

const tree = (db: typeof pg, options: object) =>
  db
    .withRecursive(
      "tree",
      db.selectFrom("orders").select("id"),
      (self) =>
        self
          .selectFrom("tree")
          .innerJoin("orders", ({ tree: t, orders }) => orders.userId.eq(t.id))
          .select(({ orders }) => ({ id: orders.id })),
      options,
    )
    .selectFrom("tree")

describe("withRecursive() search and cycle", () => {
  it("prints SEARCH and CYCLE and adds their columns to the row", () => {
    const query = pg
      .withRecursive(
        "tree",
        pg.selectFrom("orders").select("id"),
        (self) =>
          self
            .selectFrom("tree")
            .innerJoin("orders", ({ tree: t, orders }) => orders.userId.eq(t.id))
            .select(({ orders }) => ({ id: orders.id })),
        {
          search: { by: ["id"], order: "depth", set: "ord" },
          cycle: { columns: ["id"], set: "is_cycle", using: "path" },
        },
      )
      .selectFrom("tree")
      .select("id", "ord", "is_cycle", "path")
      .orderBy("ord")
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{
      id: number
      ord: unknown
      is_cycle: boolean
      path: unknown
    }>()
    expect(query.toSQL().sql).toBe(
      'WITH RECURSIVE "tree" AS (SELECT "id" FROM "orders" UNION ALL SELECT "orders"."id" AS "id" FROM "tree" INNER JOIN "orders" ON ("orders"."userId" = "tree"."id")) SEARCH DEPTH FIRST BY "id" SET "ord" CYCLE "id" SET "is_cycle" USING "path" SELECT "id", "ord", "is_cycle", "path" FROM "tree" ORDER BY "ord" ASC',
    )
  })

  it("a column that is neither in the query nor added is refused", () => {
    const query = tree(pg, { search: { by: ["id"], order: "depth", set: "ord" } })
    expect(query.select("ord" as never).toSQL().sql).toContain('SELECT "ord" FROM "tree"')
    expect(() => query.select("path" as never)).toThrow(UnknownColumnError)
  })

  it("the builder method and breadth first", () => {
    const query = pg
      .selectFrom("users")
      .withRecursive(
        "tree",
        pg.selectFrom("orders").select("id"),
        (self) => self.selectFrom("tree").select("id"),
        { distinct: true, search: { by: ["id"], order: "breadth", set: "ord" } },
      )
      .innerJoin("tree", ({ tree: t, users }) => t.id.eq(users.id))
      .select("ord")
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ ord: unknown }>()
    expect(query.toSQL().sql).toContain(') SEARCH BREADTH FIRST BY "id" SET "ord" SELECT "ord"')
  })

  it("without them the row stays the row of the seed", () => {
    const query = pg
      .withRecursive("tree", pg.selectFrom("orders").select("id"), (self) =>
        self.selectFrom("tree").select("id"),
      )
      .selectFrom("tree")
      .selectAll()
    expectTypeOf<Row<typeof query>>().toEqualTypeOf<{ id: number }>()
  })

  it("the other dialects refuse them", () => {
    for (const db of [mysql, mariadb, sqlite, mssql]) {
      for (const options of [
        { search: { by: ["id"], order: "depth", set: "ord" } },
        { cycle: { columns: ["id"], set: "c", using: "p" } },
      ]) {
        expect(() =>
          tree(db as never, options)
            .select("id")
            .toSQL(),
        ).toThrow("SEARCH / CYCLE on a recursive CTE is not supported in")
      }
    }
  })

  it("two operands may define one name only with the same search and cycle", () => {
    const side = (options: object) => tree(pg, options).select("id")
    const search = (order: string) => ({ search: { by: ["id"], order, set: "ord" } })
    const cycle = (using: string) => ({ cycle: { columns: ["id"], set: "c", using } })
    const united = side(search("depth"))
      .union(side(search("depth")))
      .toSQL().sql
    expect(united.match(/SEARCH DEPTH FIRST/g)).toHaveLength(1)
    expect(() =>
      side(search("depth"))
        .union(side(search("breadth")))
        .toSQL(),
    ).toThrow(ConflictingClausesError)
    expect(() =>
      side(cycle("p"))
        .union(side(cycle("q")))
        .toSQL(),
    ).toThrow(ConflictingClausesError)
  })

  it("refuses unknown columns, taken names and empty lists", () => {
    const make = (options: object) => () => tree(pg, options)
    expect(make({ search: { by: ["x"], order: "depth", set: "ord" } })).toThrow(
      'search.by names "x", which the query does not return',
    )
    expect(make({ search: { by: [], order: "depth", set: "ord" } })).toThrow(InvalidArgumentError)
    expect(make({ search: { by: ["id"], order: "x", set: "ord" } })).toThrow(InvalidArgumentError)
    expect(make({ search: { by: ["id"], order: "depth", set: "id" } })).toThrow(
      ConflictingClausesError,
    )
    expect(make({ cycle: { columns: ["id"], set: "c", using: "c" } })).toThrow(
      ConflictingClausesError,
    )
    expect(make({ cycle: { columns: ["id"], set: "", using: "p" } })).toThrow(InvalidArgumentError)
  })
})

describe("WITH RECURSIVE in DML (MySQL / SQLite)", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
  })
  const recursive = { recursive: true }
  const updateNode = () =>
    db
      .update("users")
      .with("cte", db.selectFrom("users").select("id"), recursive)
      .set({ id: 1 })
      .allRows()
      .build()

  it("MySQL allows recursive CTE on UPDATE", () => {
    expect(new MysqlPrinter().print(updateNode()).sql).toBe(
      "WITH RECURSIVE `cte` AS (SELECT `id` FROM `users`) UPDATE `users` SET `id` = ?",
    )
  })

  it("SQLite allows recursive CTE on INSERT", () => {
    const node = db
      .insertInto("users")
      .with("cte", db.selectFrom("users").select("id"), recursive)
      .values({ id: 1 })
      .build()
    expect(new SqlitePrinter().print(node).sql).toBe(
      'WITH RECURSIVE "cte" AS (SELECT "id" FROM "users") INSERT INTO "users" ("id") VALUES (?)',
    )
  })

  it("PG allows recursive CTE on UPDATE", () => {
    const r = new PgPrinter().print(updateNode())
    expect(r.sql).toContain("WITH RECURSIVE")
  })

  it("MSSQL emits WITH (not WITH RECURSIVE) even when recursive=true", () => {
    const r = new MssqlPrinter().print(updateNode())
    expect(r.sql).toContain("WITH [cte]")
    expect(r.sql).not.toContain("WITH RECURSIVE")
  })
})
