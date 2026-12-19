import { describe, expect, it } from "vitest"

import { InvalidParameterError } from "../../src/errors.ts"
import { and } from "../../src/query/expression.ts"
import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  serial,
  text,
  timestamp,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { dialects } from "./fixture.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      active: boolean().notNull(),
      createdAt: timestamp(),
      born: date(),
      big: bigint(),
      meta: jsonb(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      published: boolean(),
      postedAt: timestamp(),
    },
  },
})

const dbOf = (name: keyof typeof dialects) => sumak({ dialect: dialects[name], schema })

describe("a value compared with a column", () => {
  it.each([
    ["pg", "1970-01-01T00:00:00.000Z"],
    ["mysql", "1970-01-01 00:00:00.000"],
    ["sqlite", "1970-01-01T00:00:00.000Z"],
    ["mssql", "1970-01-01T00:00:00.000"],
  ] as const)("is encoded by the column's codec on %s", (name, wire) => {
    const q = dbOf(name)
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.createdAt.gt(new Date(0)))
      .toSQL()
    expect(q.params).toEqual([wire])
  })

  it("binds a boolean as 1 on SQLite and a bigint as its decimal string", () => {
    const q = dbOf("sqlite")
      .selectFrom("users")
      .select("id")
      .where(({ users }) => and(users.active.eq(true), users.big.eq(9007199254740993n)))
      .toSQL()
    expect(q.params).toEqual([1, "9007199254740993"])
  })

  it("is encoded in between, in and not in", () => {
    const q = dbOf("sqlite")
      .selectFrom("users")
      .select("id")
      .where(({ users }) =>
        and(
          users.createdAt.between(new Date(0), new Date(1000)),
          users.active.in([true, false]),
          users.big.in([1n, 2n], { negate: true }),
        ),
      )
      .toSQL()
    expect(q.params).toEqual([
      "1970-01-01T00:00:00.000Z",
      "1970-01-01T00:00:01.000Z",
      1,
      0,
      "1",
      "2",
    ])
  })

  it("is encoded when the column is on the right", () => {
    const q = dbOf("sqlite")
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.createdAt.lt(new Date(0)))
      .toSQL()
    expect(q.params).toEqual(["1970-01-01T00:00:00.000Z"])
  })

  it("is encoded in a join condition, an alias and a correlated subquery", () => {
    const q = dbOf("sqlite")
      .selectFrom("users", "u")
      .innerJoin("posts", "p", ({ u, p }) => and(p.userId.eq(u.id), p.published.eq(true)))
      .select(({ u }) => ({ id: u.id }))
      .where(({ p }) => p.postedAt.gt(new Date(0)))
      .toSQL()
    expect(q.params).toEqual([1, "1970-01-01T00:00:00.000Z"])
  })

  it("is encoded in an UPDATE and a DELETE", () => {
    const update = dbOf("sqlite")
      .update("users")
      .set({ active: false })
      .where(({ users }) => users.createdAt.lt(new Date(0)))
      .toSQL()
    expect(update.params).toEqual([0, "1970-01-01T00:00:00.000Z"])
    const del = dbOf("sqlite")
      .deleteFrom("users")
      .where(({ users }) => users.active.eq(false))
      .toSQL()
    expect(del.params).toEqual([0])
  })

  it("is left as it is for a column without a codec", () => {
    const q = dbOf("sqlite")
      .selectFrom("users")
      .select("id")
      .where(({ users }) => and(users.name.eq("a"), users.id.gt(3)))
      .toSQL()
    expect(q.params).toEqual(["a", 3])
  })

  it("is refused when the column cannot take it: a date column and a bad string", () => {
    expect(() =>
      dbOf("pg")
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.born.eq("2024-02-30"))
        .toSQL(),
    ).toThrow('"users.born" takes a YYYY-MM-DD string or a Date')
    expect(() =>
      dbOf("pg")
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.born.eq("2024-02-30"))
        .toSQL(),
    ).toThrow(InvalidParameterError)
  })

  it("still refuses an object compared with a JSON column", () => {
    expect(() =>
      dbOf("pg")
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.meta.eq({ a: 1 }))
        .toSQL(),
    ).toThrow("unsupported type object")
  })
})
