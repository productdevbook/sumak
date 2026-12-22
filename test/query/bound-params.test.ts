import { format } from "mysql2"
import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { validators } from "../../src/plugin/validators.ts"
import { val } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, jsonb, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      age: integer(),
      meta: jsonb(),
      seen: timestamp(),
    },
  },
})

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
} as const

const unsupported = (n: number) =>
  `parameter ${n} has unsupported type object; a json column takes objects through the schema, otherwise use sql.json()`

const seenOnTheWire = {
  pg: "2026-01-02T00:00:00.000Z",
  mysql: "2026-01-02 00:00:00.000",
  sqlite: "2026-01-02T00:00:00.000Z",
  mssql: "2026-01-02T00:00:00.000",
} as const

describe.each(Object.entries(dialects))("bound values on %s", (name, dialect) => {
  const any = sumak({ dialect: dialect as never, schema }) as any

  const where = (value: unknown) =>
    any
      .selectFrom("users")
      .select("id")
      .where(({ users }: any) => users.name.eq(value))
      .toSQL()

  it("refuses an object as a comparison value", () => {
    expect(() => where({ name: 1 })).toThrow(unsupported(1))
  })

  it("refuses an array as a comparison value", () => {
    expect(() => where([1, 2])).toThrow(unsupported(1))
  })

  it("refuses NaN, Infinity and an invalid Date", () => {
    expect(() => where(Number.NaN)).toThrow("numbers must be finite")
    expect(() => where(Infinity)).toThrow("numbers must be finite")
    expect(() => where(new Date("x"))).toThrow("Invalid Date")
  })

  it("names the position of the offending value in an IN list", () => {
    expect(() =>
      any
        .selectFrom("users")
        .select("id")
        .where(({ users }: any) => users.age.in([1, 2, { a: 1 }]))
        .toSQL(),
    ).toThrow(unsupported(3))
  })

  it("refuses a query used as a value and points at scalar()", () => {
    const sub = any.selectFrom("users").select("name")
    expect(() => where(sub)).toThrow("pass a subquery through scalar()")
  })

  it("refuses an object inside a sql template", () => {
    expect(() => where(sql`lower(${{ a: 1 } as never})`)).toThrow(unsupported(1))
  })

  it("refuses an object written to a column that is not JSON", () => {
    expect(() =>
      any
        .insertInto("users")
        .values({ name: { a: 1 } })
        .toSQL(),
    ).toThrow(unsupported(1))
    expect(() =>
      any
        .update("users")
        .set({ name: ["a"] })
        .allRows()
        .toSQL(),
    ).toThrow(unsupported(1))
  })

  it("still binds plain values", () => {
    const date = new Date("2026-01-02T00:00:00Z")
    const q = any.insertInto("users").values({ name: "a", age: 3, seen: date }).toSQL()
    expect(q.params).toEqual(["a", 3, seenOnTheWire[name as keyof typeof seenOnTheWire]])
    expect(where(5n).params).toEqual(["5"])
  })

  it("a JSON column takes an object or array through the schema", () => {
    const insert = any
      .insertInto("users")
      .values({ name: "a", meta: { a: [1] } })
      .toSQL()
    expect(insert.params).toEqual(["a", '{"a":[1]}'])
    const update = any
      .update("users")
      .set({ meta: [1, 2] })
      .allRows()
      .toSQL()
    expect(update.params).toEqual(["[1,2]"])
  })

  it("sql.json() binds JSON text wherever a value goes", () => {
    const q = any
      .selectFrom("users")
      .select("id")
      .where(({ users }: any) => users.meta.eq(sql.json({ a: 1 })))
      .toSQL()
    expect(q.params).toEqual(['{"a":1}'])
    const nested = where(sql`${sql.json({ a: 1 })}`)
    expect(nested.params).toEqual(['{"a":1}'])
  })

  it("checks a value bound into a compiled query when it is bound", () => {
    const compiled = any
      .selectFrom("users")
      .select("id")
      .where(({ users }: any) => users.name.eq(placeholder("name")))
      .toCompiled()
    expect(compiled({ name: "ann" }).params).toEqual(["ann"])
    expect(() => compiled({ name: { name: 1 } })).toThrow(unsupported(1))
    expect(() => compiled({ name: [1] })).toThrow(unsupported(1))
    expect(() => compiled({ name: Number.NaN })).toThrow("numbers must be finite")
  })

  it("checks every placeholder of a wide compiled query", () => {
    const compiled = any
      .selectFrom("users")
      .select("id")
      .where(({ users }: any) =>
        users.name
          .eq(placeholder("a"))
          .and(users.name.eq(placeholder("b")))
          .and(users.name.eq(placeholder("c")))
          .and(users.name.eq(placeholder("d")))
          .and(users.name.eq(placeholder("e"))),
      )
      .toCompiled()
    expect([...compiled({ a: "1", b: "2", c: "3", d: "4", e: "5" }).params].sort()).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ])
    expect(() => compiled({ a: "1", b: "2", c: "3", d: "4", e: {} })).toThrow(
      /^parameter [1-5] has unsupported type object/,
    )
  })
})

describe("sql.array()", () => {
  it("binds an array on pg", () => {
    const db = sumak({ dialect: pgDialect(), schema }) as any
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }: any) => users.name.eq(sql.array(["a", "b"])))
      .toSQL()
    expect(q.params).toEqual([["a", "b"]])
  })

  it.each(["mysql", "sqlite", "mssql"] as const)("is refused on %s", (name) => {
    const db = sumak({ dialect: dialects[name] as never, schema }) as any
    expect(() =>
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }: any) => users.name.eq(sql.array(["a"])))
        .toSQL(),
    ).toThrow(/not supported in/)
  })
})

describe("the mysql2 text-protocol formatter", () => {
  const db = sumak({ dialect: mysqlDialect(), schema }) as any

  it("would read an object or an array as SQL, which is why none reaches it", () => {
    expect(format("UPDATE t SET ?", [{ name: 1 }])).toBe("UPDATE t SET `name` = 1")
    expect(format("SELECT ? AS x", [[1, 2]])).toBe("SELECT 1, 2 AS x")
  })

  it("never receives an object or array from a query that compiles", () => {
    const date = new Date("2026-01-02T00:00:00Z")
    const queries = [
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }: any) =>
          users.name
            .eq("x")
            .and(users.age.in([1, 2, 3]))
            .and(users.seen.gt(date)),
        )
        .toSQL(),
      db
        .insertInto("users")
        .values({ name: "a", meta: { a: 1 }, age: 2n })
        .toSQL(),
      db
        .update("users")
        .set({ meta: [1, 2], name: "b" })
        .allRows()
        .toSQL(),
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }: any) => users.meta.eq(sql.json({ k: [true] })))
        .toSQL(),
    ]
    for (const q of queries) {
      for (const param of q.params) {
        const plain =
          param === null ||
          ["string", "number", "boolean"].includes(typeof param) ||
          param instanceof Date ||
          param instanceof Uint8Array
        expect(plain, JSON.stringify(param)).toBe(true)
      }
    }
    expect(format(queries[1].sql, queries[1].params)).toBe(
      "INSERT INTO `users` (`name`, `meta`, `age`) VALUES ('a', '{\\\"a\\\":1}', '2')",
    )
    expect(format(queries[2].sql, queries[2].params)).toBe(
      "UPDATE `users` SET `meta` = '[1,2]', `name` = 'b'",
    )
  })

  it("refuses the request-shaped values that would change the predicate", () => {
    for (const hostile of [{ name: 1 }, ["a", "b"], { $ne: null }]) {
      expect(() =>
        db
          .selectFrom("users")
          .select("id")
          .where(({ users }: any) => users.name.eq(hostile))
          .toSQL(),
      ).toThrow("unsupported type object")
    }
  })

  it("accepts val() of a plain value", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }: any) => users.name.eq(val("x")))
      .toSQL()
    expect(format(q.sql, q.params)).toBe("SELECT `id` FROM `users` WHERE (`name` = 'x')")
  })
})

describe("a JSON column under the validators plugin", () => {
  it("hands the validator the object, not its bound form", () => {
    const seen: unknown[] = []
    const db = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [
        validators({
          users: {
            meta: (v) => {
              seen.push(v)
              return true
            },
          },
        }),
      ],
    }) as any
    db.insertInto("users")
      .values({ name: "a", meta: { a: 1 } })
      .toSQL()
    expect(seen).toEqual([{ a: 1 }])
  })
})

describe("BigInt params coerced to string for driver safety", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
    }),
  })

  it("BigInt value becomes a decimal string in params", () => {
    const big = 9007199254740993n // Number.MAX_SAFE_INTEGER + 2
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.id.eq(big as any))
      .select("id")
      .toSQL()
    expect(q.params).toEqual(["9007199254740993"])
    // No bare BigInt in the array — that's what PG drivers reject.
    expect(q.params.every((p) => typeof p !== "bigint")).toBe(true)
  })
})
