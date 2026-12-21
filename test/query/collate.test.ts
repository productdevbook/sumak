import { describe, expect, expectTypeOf, it } from "vitest"

import { SecurityError, UnsafeInputError } from "../../src/errors.ts"
import type { Expression } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { expectSql, roots } from "./functions-fixture.ts"

describe("collate()", () => {
  it("quotes the name on PostgreSQL and SQLite, and prints it bare elsewhere", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("events")
          .select("id")
          .where(({ events: e }) => e.name.collate("Some_Name").eq("a"))
          .orderBy(({ events: e }) => e.label.collate("C").asc()),
      {
        pg: [
          'SELECT "id" FROM "events" WHERE ("name" COLLATE "Some_Name" = $1) ORDER BY "label" COLLATE "C" ASC',
          ["a"],
        ],
        mysql: [
          "SELECT `id` FROM `events` WHERE (`name` COLLATE Some_Name = ?) ORDER BY `label` COLLATE C ASC",
          ["a"],
        ],
        sqlite: [
          'SELECT "id" FROM "events" WHERE ("name" COLLATE "Some_Name" = ?) ORDER BY "label" COLLATE "C" ASC',
          ["a"],
        ],
        mssql: [
          "SELECT [id] FROM [events] WHERE ([name] COLLATE Some_Name = @p0) ORDER BY [label] COLLATE C ASC",
          ["a"],
        ],
      },
    )
  })

  it("is an output with an alias", () => {
    expectSql(
      (q) => q.selectFrom("events").select(({ events: e }) => ({ n: e.name.collate("C") })),
      { pg: ['SELECT "name" COLLATE "C" AS "n" FROM "events"'] },
    )
  })

  it("parenthesises an operand that ends in an operator", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select(({ events: e }) => ({
          a: e.doc.text("k").collate("C"),
          b: sql<string>`${e.name} || 'x'`.collate("C"),
        })),
      {
        pg: [
          `SELECT ("doc"->>'k') COLLATE "C" AS "a", ("events"."name" || 'x') COLLATE "C" AS "b" FROM "events"`,
        ],
      },
    )
  })

  it("can be written twice for an emulated NULLS position", () => {
    const query = roots.mssql
      .selectFrom("events")
      .select("id")
      .orderBy(({ events: e }) => e.label.collate("C").asc().nullsLast())
    expect(query.toSQL().sql).toContain("[label] COLLATE C IS NULL")
  })

  const print = (dialect: keyof typeof roots, name: string) => () =>
    roots[dialect]
      .selectFrom("events")
      .select(({ events: e }) => ({ n: e.name.collate(name) }))
      .toSQL().sql

  it.each(["en_US.utf8", "de-DE-x-icu", "tr_TR@euro"])(
    "%s is a name where it is quoted",
    (name) => {
      expect(print("pg", name)()).toContain(`COLLATE "${name}"`)
      expect(print("sqlite", name)()).toContain(`COLLATE "${name}"`)
      expect(print("mysql", name)).toThrow(UnsafeInputError)
      expect(print("mssql", name)).toThrow(UnsafeInputError)
    },
  )

  it.each(['C"; DROP TABLE x; --', "", "a b", "x'", "C\n", "a/*", "ü"])(
    "%j throws a SecurityError on every dialect",
    (name) => {
      for (const dialect of ["pg", "mysql", "sqlite", "mssql"] as const) {
        expect(print(dialect, name), dialect).toThrow(SecurityError)
      }
    },
  )

  it("keeps the type, and takes strings only", () => {
    roots.pg.selectFrom("events").select(({ events: e }) => {
      expectTypeOf(e.name.collate("C")).toEqualTypeOf<Expression<string>>()
      expectTypeOf(e.label.collate("C")).toEqualTypeOf<Expression<string | null>>()
      // @ts-expect-error a number has no collation
      e.points.collate("C")
      return { id: e.id }
    })
  })
})
