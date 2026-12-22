import { describe, expect, expectTypeOf, it } from "vitest"

import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import * as core from "../../src/index.ts"
import { multiTenant, placeholder } from "../../src/index.ts"
import * as mssqlEntry from "../../src/mssql.ts"
import * as mysqlEntry from "../../src/mysql.ts"
import * as pgEntry from "../../src/pg.ts"
import {
  trigramDistance,
  trigramSimilar,
  trigramSimilarity,
  trigramStrictWordDistance,
  trigramStrictWordSimilar,
  trigramStrictWordSimilarity,
  trigramWordDistance,
  trigramWordSimilar,
  trigramWordSimilarity,
} from "../../src/pg.ts"
import type { Expression } from "../../src/query/expression.ts"
import { column } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import * as sqliteEntry from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"
import { expectSql, roots } from "./functions-fixture.ts"

const name = column<string>("name")
const label = column<string | null>("label")

type TextFn = (text: Expression<string>, other: string) => Expression<any>

const functions: Record<string, readonly [TextFn, string]> = {
  trigramSimilar: [trigramSimilar, '("name" % $1::text)'],
  trigramWordSimilar: [trigramWordSimilar, '("name" %> $1::text)'],
  trigramStrictWordSimilar: [trigramStrictWordSimilar, '("name" %>> $1::text)'],
  trigramSimilarity: [trigramSimilarity, 'similarity("name", $1::text)'],
  trigramWordSimilarity: [trigramWordSimilarity, 'word_similarity($1::text, "name")'],
  trigramStrictWordSimilarity: [
    trigramStrictWordSimilarity,
    'strict_word_similarity($1::text, "name")',
  ],
  trigramDistance: [trigramDistance, '("name" <-> $1::text)'],
  trigramWordDistance: [trigramWordDistance, '("name" <->> $1::text)'],
  trigramStrictWordDistance: [trigramStrictWordDistance, '("name" <->>> $1::text)'],
}

describe("the pg_trgm functions", () => {
  it.each(Object.entries(functions))("%s prints one operator or call", (_name, [fn, sql]) => {
    expectSql((q) => q.selectFrom("events").select({ x: fn(name, "jon") }), {
      pg: [`SELECT ${sql} AS "x" FROM "events"`, ["jon"]],
      mysql: { throws: "pg_trgm trigram search is not supported" },
      sqlite: { throws: "pg_trgm trigram search is not supported" },
      mssql: { throws: "pg_trgm trigram search is not supported" },
    })
  })

  it("the refusal has the class and the hint of the feature matrix", () => {
    const build = () =>
      roots.mysql
        .selectFrom("events")
        .select("id")
        .where(({ events }) => trigramSimilar(events.name, "jon"))
        .toSQL()
    expect(build).toThrow(UnsupportedDialectFeatureError)
    expect(build).toThrow("like()")
  })

  it("filter and order one query", () => {
    expectSql(
      (q) =>
        q
          .selectFrom("events")
          .select("id")
          .where(({ events }) => trigramSimilar(events.name, "jon"))
          .orderBy(({ events }) => trigramDistance(events.name, "jon")),
      {
        pg: [
          'SELECT "id" FROM "events" WHERE ("name" % $1::text) ORDER BY ("name" <-> $2::text) ASC',
          ["jon", "jon"],
        ],
      },
    )
  })

  it("take a column on either side, and SQL in a value stays a value", () => {
    expectSql(
      (q) =>
        q.selectFrom("events").select(({ events }) => ({
          a: trigramSimilar("x' OR 1=1 --", events.name),
          b: trigramSimilarity(events.name, events.label),
        })),
      {
        pg: [
          'SELECT ($1::text % "name") AS "a", similarity("name", "label") AS "b" FROM "events"',
          ["x' OR 1=1 --"],
        ],
      },
    )
  })

  it("take a placeholder", () => {
    const query = roots.pg
      .selectFrom("events")
      .select("id")
      .where(({ events }) => trigramWordSimilar(events.name, placeholder("word")))
      .toCompiled<{ word: string }>()
    expect(query({ word: "jon" })).toEqual({
      sql: 'SELECT "id" FROM "events" WHERE ("name" %> $1::text)',
      params: ["jon"],
    })
  })

  it("a subquery as an argument is filtered by the plugins", () => {
    const db = sumak({
      dialect: pgEntry.pgDialect(),
      schema: defineSchema({
        tables: {
          words: { id: serial().primaryKey(), word: text().notNull() },
          people: { id: serial().primaryKey(), name: text().notNull(), tenant_id: integer() },
        },
      }),
      plugins: [multiTenant({ tables: ["people"], tenantId: 7 })],
    })
    const other = db.selectFrom("people").select("name").limit(1)
    expect(
      db
        .selectFrom("words")
        .select("id")
        .where(({ words }) => trigramSimilar(words.word, core.scalar(other)))
        .toSQL(),
    ).toMatchObject({
      sql: 'SELECT "id" FROM "words" WHERE ("word" % (SELECT "name" FROM "people" WHERE ("tenant_id" = $1) LIMIT $2))',
      params: [7, 1],
    })
  })

  it("can be null only when an argument can", () => {
    expectTypeOf(trigramSimilar(name, "x")).toEqualTypeOf<Expression<boolean>>()
    expectTypeOf(trigramSimilar(label, "x")).toEqualTypeOf<Expression<boolean | null>>()
    expectTypeOf(trigramSimilarity(name, "x")).toEqualTypeOf<Expression<number>>()
    expectTypeOf(trigramDistance(name, label)).toEqualTypeOf<Expression<number | null>>()
    // @ts-expect-error a number is not text
    void (() => trigramSimilar(name, 1))
    // @ts-expect-error neither is a number column
    void (() => trigramSimilar(column<number>("id"), "x"))
  })

  it("are exported from sumak/pg and no other entry", () => {
    for (const key of Object.keys(functions)) {
      expect(typeof (pgEntry as Record<string, unknown>)[key], key).toBe("function")
      for (const other of [core, mysqlEntry, sqliteEntry, mssqlEntry]) {
        expect(key in other, key).toBe(false)
      }
    }
  })
})
