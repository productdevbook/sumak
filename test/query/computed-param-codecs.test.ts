import { describe, expect, it } from "vitest"

import { InvalidParameterError } from "../../src/errors.ts"
import { placeholder, softDelete } from "../../src/index.ts"
import { and, scalar } from "../../src/query/expression.ts"
import { coalesce, lag, max, min, nullif, sum } from "../../src/query/functions.ts"
import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  numeric,
  timestamp,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { dialects } from "./fixture.ts"

const schema = defineSchema({
  tables: {
    items: {
      id: integer().primaryKey(),
      name: varchar(40),
      at: timestamp(),
      born: date(),
      big: bigint(),
      price: numeric(10, 2),
      on: boolean(),
      meta: jsonb(),
      deletedAt: timestamp(),
    },
  },
})

type Name = keyof typeof dialects
const names = ["pg", "mysql", "sqlite", "mssql"] as const
const dbOf = (name: Name) => sumak({ dialect: dialects[name], schema })
const EPOCH = new Date(0)
const WIRE = {
  pg: "1970-01-01T00:00:00.000Z",
  mysql: "1970-01-01 00:00:00.000",
  sqlite: "1970-01-01T00:00:00.000Z",
  mssql: "1970-01-01T00:00:00.000",
} as const
const YES = { pg: true, mysql: true, sqlite: 1, mssql: true } as const

const source = (name: Name) =>
  dbOf(name).selectFrom("items").select("id", "name", "at", "born", "big", "price", "on", "meta")

describe("a value compared with a computed column is encoded by the codec behind it", () => {
  it.each(names)("a column of a derived table on %s", (name) => {
    const q = dbOf(name)
      .selectFrom(source(name).as("d"))
      .select("id")
      .where(({ d }) => and(d.at.gt(EPOCH), d.big.eq(5n), d.on.eq(true)))
      .toSQL()
    expect(q.params).toEqual([WIRE[name], "5", YES[name]])
  })

  it.each(names)("a column of a CTE on %s", (name) => {
    const q = dbOf(name)
      .with("c", source(name))
      .selectFrom("c")
      .select("id")
      .where(({ c }) => and(c.at.between(EPOCH, EPOCH), c.big.in([1n, 2n])))
      .toSQL()
    expect(q.params).toEqual([WIRE[name], WIRE[name], "1", "2"])
  })

  it.each(names)("an aggregate in HAVING on %s", (name) => {
    const q = dbOf(name)
      .selectFrom("items")
      .select("id")
      .groupBy("id")
      .having(({ items: i }) => and(min(i.at).lt(EPOCH), max(i.big).eq(5n), sum(i.big).gt(6n)))
      .toSQL()
    expect(q.params).toEqual([WIRE[name], "5", "6"])
  })

  it.each(names)("a subquery, coalesce() and nullif() on %s", (name) => {
    const db = dbOf(name)
    const oldest = db.selectFrom("items", "o").select(({ o }) => ({ at: min(o.at) }))
    const q = db
      .selectFrom("items")
      .select("id")
      .where(({ items: i }) =>
        and(
          scalar(oldest).eq(EPOCH),
          coalesce(i.at, EPOCH).eq(EPOCH),
          nullif(i.at, EPOCH).eq(EPOCH),
          coalesce(i.on, true).eq(true),
        ),
      )
      .toSQL()
    expect(q.params.filter((p) => p === WIRE[name])).toHaveLength(5)
    expect(q.params.slice(-2)).toEqual([YES[name], YES[name]])
  })

  it("inside a subquery that reads a derived table of its own", () => {
    const db = dbOf("mysql")
    const inner = db
      .selectFrom(source("mysql").as("d"))
      .select("id")
      .where(({ d }) => d.at.eq(EPOCH))
    const q = db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.id.in(inner))
      .toSQL()
    expect(q.params).toEqual([WIRE.mysql])
  })

  it("through two derived tables, an alias and a plugin's filter", () => {
    const db = sumak({
      dialect: dialects.mysql,
      schema,
      plugins: [softDelete({ tables: ["items"], column: "deletedAt" })],
    })
    const one = db.selectFrom("items").select(({ items }) => ({ seen: items.at }))
    const two = db.selectFrom(one.as("a")).select(({ a }) => ({ last: max(a.seen) }))
    const q = db
      .selectFrom(two.as("b"))
      .select("last")
      .where(({ b }) => b.last.gt(EPOCH))
      .toSQL()
    expect(q.params).toEqual([WIRE.mysql])
  })

  it.each(names)("a sum read as a number takes a fraction on %s", (name) => {
    const counts = defineSchema({
      tables: { hits: { id: integer().primaryKey(), n: bigint({ mode: "number" }) } },
    })
    const q = sumak({ dialect: dialects[name], schema: counts })
      .selectFrom("hits")
      .select("id")
      .groupBy("id")
      .having(({ hits }) => sum(hits.n).gt(99.5))
      .toSQL()
    expect(q.params).toEqual([99.5])
    expect(q.paramTypes?.[0]).toBeUndefined()
  })

  it("refuses a value the column would refuse", () => {
    const bad = dbOf("pg")
      .selectFrom(source("pg").as("d"))
      .select("id")
      .where(({ d }) => d.born.eq("2024-02-30"))
    expect(() => bad.toSQL()).toThrow(InvalidParameterError)
  })

  it("still refuses an object compared with a JSON column", () => {
    const bad = dbOf("pg")
      .selectFrom(source("pg").as("d"))
      .select("id")
      .where(({ d }) => d.meta.eq({ a: 1 }))
    expect(() => bad.toSQL()).toThrow("unsupported type object")
  })

  it("encodes the value of a compiled query", () => {
    const compiled = dbOf("mysql")
      .selectFrom(source("mysql").as("d"))
      .select("id")
      .where(({ d }) => d.at.eq(placeholder("at")))
      .toCompiled<{ at: Date }>()
    expect(compiled({ at: EPOCH }).params).toEqual([WIRE.mysql])
  })

  it("types the parameter on SQL Server, but not by the length of the column", () => {
    const q = dbOf("mssql")
      .selectFrom(source("mssql").as("d"))
      .select("id")
      .where(({ d }) => and(d.at.eq(EPOCH), d.big.eq(5n), d.name.eq("a")))
      .toSQL()
    expect(q.paramTypes).toEqual([{ kind: "datetime2" }, { kind: "bigint" }, undefined])
  })
})

describe("SQLite, where text never equals a number", () => {
  const db = dbOf("sqlite")

  it("casts a bigint or numeric value next to an expression", () => {
    const q = db
      .selectFrom("items")
      .select("id")
      .groupBy("id")
      .having(({ items: i }) => and(max(i.big).eq(5n), sum(i.price).lt("1.50")))
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "id" FROM "items" GROUP BY "id" HAVING ((MAX("big") = CAST(? AS INTEGER)) AND (SUM("price") < CAST(? AS NUMERIC)))',
    )
    expect(q.params).toEqual(["5", "1.50"])
  })

  it("casts the values of nullif() and coalesce(), but not the offset of lag()", () => {
    const q = db
      .selectFrom("items")
      .select(({ items: i }) => ({
        a: nullif(i.big, 2n),
        b: coalesce(i.big, 0n),
        c: lag(i.big, 1, 3n).over({ orderBy: [i.id.asc()] }),
      }))
      .toSQL()
    expect(q.sql).toContain('NULLIF("big", CAST(? AS INTEGER))')
    expect(q.sql).toContain('COALESCE("big", CAST(? AS INTEGER))')
    expect(q.sql).toContain('LAG("big", 1, CAST(? AS INTEGER))')
  })

  it("leaves a value next to a column of a table as it was", () => {
    const q = db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.big.eq(5n))
      .toSQL()
    expect(q.sql).toBe('SELECT "id" FROM "items" WHERE ("big" = ?)')
  })
})
