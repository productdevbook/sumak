import { describe, expect, it } from "vitest"

import {
  audit,
  bigint,
  boolean,
  char,
  defaults,
  defineSchema,
  integer,
  InvalidArgumentError,
  InvalidQueryError,
  jsonb,
  multiTenant,
  namedEnum,
  numeric,
  placeholder,
  serial,
  sql,
  sumak,
  text,
  timestamp,
  timestamptz,
  UnsupportedDialectFeatureError,
  varchar,
} from "../../src/index.ts"
import { mssqlDialect } from "../../src/mssql.ts"
import { mysqlDialect } from "../../src/mysql.ts"
import { pgDialect } from "../../src/pg.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { sqliteDialect } from "../../src/sqlite.ts"

const mood = namedEnum("mood", ["sad", "ok"])

const schema = defineSchema({
  enums: [mood],
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      age: integer(),
      tenantId: integer(),
      createdAt: timestamp(),
      updatedAt: timestamp(),
      tags: text().array(),
    },
    typed: {
      big: bigint(),
      short: varchar(10),
      code: char(3),
      price: numeric(10, 2),
      at: timestamptz(),
      flag: boolean(),
      doc: jsonb<{ n: number }>(),
      mood: mood.column(),
    },
  },
})

const open = (plugins: SumakPlugin[] = []) => sumak({ dialect: pgDialect(), schema, plugins })
const db = open()
const unnest = { strategy: "unnest" } as const

// oxlint-disable-next-line typescript/no-explicit-any
type Loose = any

describe("values(rows, { strategy: 'unnest' })", () => {
  it("binds one array per column", () => {
    const q = db
      .insertInto("users")
      .values(
        [
          { name: "Ada", age: 36 },
          { name: "Bob", age: null },
        ],
        unnest,
      )
      .toSQL()
    expect(q).toMatchObject({
      sql: 'INSERT INTO "users" ("name", "age") SELECT * FROM unnest($1::text[], $2::int4[])',
      params: [
        ["Ada", "Bob"],
        [36, null],
      ],
    })
  })

  it("prints the same text for 1 and 10,000 rows, past the parameter limit", () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `u${i}`, age: i }))
    const one = db.insertInto("users").values(rows(1), unnest).toSQL()
    const many = db.insertInto("users").values(rows(50_000), unnest).toSQL()
    expect(many.sql).toBe(one.sql)
    expect(many.params).toHaveLength(2)
    expect(many.params[0]).toHaveLength(50_000)
  })

  it("takes the types from the schema, without a length that would cut a value off", () => {
    const at = new Date("2026-01-02T03:04:05.000Z")
    const q = db
      .insertInto("typed")
      .values(
        {
          big: 12n,
          short: "abc",
          code: "abc",
          price: "1.50",
          at,
          flag: true,
          doc: { n: 1 },
          mood: "ok",
        } as Loose,
        unnest,
      )
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "typed" ("big", "short", "code", "price", "at", "flag", "doc", "mood") SELECT * FROM ' +
        "unnest($1::int8[], $2::varchar[], $3::bpchar[], $4::numeric[], $5::timestamptz[], $6::boolean[], $7::jsonb[], $8::mood[])",
    )
    expect(q.params[0]).toEqual(["12"])
    expect(q.params[5]).toEqual([true])
    expect(q.params[6]).toEqual(['{"n":1}'])
    expect(q.params[7]).toEqual(["ok"])
  })

  it("works with RETURNING, ON CONFLICT and OVERRIDING", () => {
    const q = db
      .insertInto("users")
      .values({ id: 1, name: "Ada" }, unnest)
      .overridingUserValue()
      .onConflict(["id"])
      .doUpdate(({ excluded }) => ({ name: excluded.name, age: 5 }))
      .returning("id")
      .toSQL()
    expect(q).toMatchObject({
      sql:
        'INSERT INTO "users" ("id", "name") OVERRIDING USER VALUE SELECT * FROM unnest($1::int4[], $2::text[]) ' +
        'ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name", "age" = $3 RETURNING "id"',
      params: [[1], ["Ada"], 5],
    })
  })

  it("moves an expression that is the same in every row to the select list", () => {
    const now = () => sql<Date>`now()`
    const q = db
      .insertInto("users")
      .values(
        [
          { createdAt: now(), name: "Ada" },
          { createdAt: now(), name: "Bob" },
        ],
        unnest,
      )
      .toSQL()
    expect(q).toMatchObject({
      sql: 'INSERT INTO "users" ("name", "createdAt") SELECT *, now() FROM unnest($1::text[])',
      params: [["Ada", "Bob"]],
    })
  })

  it("carries the columns of plugins in the arrays", () => {
    let next = 0
    const q = open([
      multiTenant({ tables: ["users"], column: "tenantId", tenantId: 7 }),
      audit({ tables: ["users"], createdAt: "createdAt", updatedAt: "updatedAt" }),
      defaults({ users: { age: () => ++next } }),
    ])
      .insertInto("users")
      .values([{ name: "Ada" }, { name: "Bob" }], unnest)
      .toSQL()
    expect(q).toMatchObject({
      sql:
        'INSERT INTO "users" ("name", "tenantId", "age", "createdAt", "updatedAt") ' +
        "SELECT *, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM unnest($1::text[], $2::int4[], $3::int4[])",
      params: [
        ["Ada", "Bob"],
        [7, 7],
        [1, 2],
      ],
    })
  })

  it("writes the arrays into toDebugSQL()", () => {
    const rows = [
      { name: "Ada", age: 36 },
      { name: "Bob", age: null },
    ]
    expect(db.insertInto("users").values(rows, unnest).toDebugSQL()).toBe(
      `INSERT INTO "users" ("name", "age") SELECT * FROM unnest(ARRAY['Ada', 'Bob']::text[], ARRAY[36, NULL]::int4[])`,
    )
  })

  it("reads a tenant id at every call of a compiled query", () => {
    let current = 1
    const insert = open([
      multiTenant({ tables: ["users"], column: "tenantId", tenantId: () => current }),
    ])
      .insertInto("users")
      .values([{ name: "Ada" }, { name: "Bob" }], unnest)
      .toCompiled()
    expect(insert({}).params).toEqual([
      ["Ada", "Bob"],
      [1, 1],
    ])
    current = 2
    expect(insert({}).params).toEqual([
      ["Ada", "Bob"],
      [2, 2],
    ])
  })

  it("throws for what an array cannot carry", () => {
    const insert = db.insertInto("users") as Loose
    const cases: [rows: Loose, message: string][] = [
      [[{ name: "a", age: 1 }, { name: "b" }], '"age" of "users" is not set in every row'],
      [{ name: "a", tags: ["x"] }, '"tags" of "users"'],
      [[{ name: "a" }, { name: sql`upper('b')` }], "mixes values and expressions"],
      [
        [
          { name: "a", createdAt: sql`now()` },
          { name: "b", createdAt: sql`now() + interval '1 day'` },
        ],
        "a different expression per row",
      ],
      [{ name: "a", age: sql`abs(${1})` }, "an expression with a parameter"],
      [
        [
          { name: "a", age: sql`1` },
          { name: "b", age: sql`abs(${5n as Loose})` },
        ],
        "an expression with a parameter",
      ],
      [{ name: placeholder("n") }, "a placeholder()"],
      [{ createdAt: sql`now()` }, "needs a column of plain values"],
    ]
    for (const [rows, message] of cases) {
      const run = () => insert.values(rows, unnest).toSQL()
      expect(run, message).toThrow(InvalidQueryError)
      expect(run, message).toThrow(message)
    }
    expect(() => insert.values([], unnest)).toThrow("requires at least one row")
    expect(() => insert.values({ name: "a" }, { strategy: "copy" })).toThrow(InvalidArgumentError)
    expect(() => insert.values({ name: Number.NaN }, unnest).toSQL()).toThrow("must be finite")
  })

  it("is refused on the other dialects, in types and at run time", () => {
    const my = sumak({ dialect: mysqlDialect(), schema })
    const ms = sumak({ dialect: mssqlDialect(), schema })
    const lite = sumak({ dialect: sqliteDialect(), schema })
    for (const other of [my, ms, lite]) {
      expect(() => (other as Loose).insertInto("users").values({ name: "a" }, unnest)).toThrow(
        UnsupportedDialectFeatureError,
      )
      const node = db.insertInto("users").values({ name: "a" }, unnest).build()
      expect(() => (other as Loose).compile(node)).toThrow(UnsupportedDialectFeatureError)
    }
    void (() => {
      // @ts-expect-error the unnest strategy is not available on mysql
      my.insertInto("users").values({ name: "a" }, unnest)
      // @ts-expect-error the unnest strategy is not available on mssql
      ms.insertInto("users").values({ name: "a" }, unnest)
      // @ts-expect-error the unnest strategy is not available on sqlite
      lite.insertInto("users").values({ name: "a" }, unnest)
    })
  })
})
