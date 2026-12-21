import { describe, expect, it } from "vitest"

import { InvalidArgumentError } from "../../src/errors.ts"
import { count, rowNumber } from "../../src/query/functions.ts"
import { expectSql, roots } from "./functions-fixture.ts"
import { roots as writeRoots } from "./write-fixture.ts"

const bad = [
  [Number.NaN, "NaN"],
  [-1, "-1"],
  [1.5, "1.5"],
  [Infinity, "Infinity"],
  ["5", '"5"'],
  [Number.MAX_SAFE_INTEGER + 2, String(Number.MAX_SAFE_INTEGER + 2)],
] as const

describe.each(Object.entries(roots))("limit and offset on %s", (_, root) => {
  it.each(bad)("limit(%s) throws InvalidArgumentError", (value, shown) => {
    const run = () =>
      root
        .selectFrom("events")
        .select("id")
        .limit(value as never)
    expect(run).toThrow(InvalidArgumentError)
    expect(run).toThrow(`.limit() needs a non-negative integer, got ${shown}`)
  })

  it.each(bad)("offset(%s) throws InvalidArgumentError", (value, shown) => {
    const run = () =>
      root
        .selectFrom("events")
        .select("id")
        .offset(value as never)
    expect(run).toThrow(InvalidArgumentError)
    expect(run).toThrow(`.offset() needs a non-negative integer, got ${shown}`)
  })

  it.each(bad)("a cursor limit of %s throws", (value, shown) => {
    const run = () =>
      root
        .selectFrom("events")
        .select("id")
        .cursor(({ events }) => events.id, { limit: value as never })
    expect(run).toThrow(`.limit() needs a non-negative integer, got ${shown}`)
  })
})

describe.each(Object.entries(roots))("forSystemTime() on %s", (_, root) => {
  it("a derived table is not a table source", () => {
    const sub = root.selectFrom("events").select("id").as("x")
    expect(() => root.selectFrom(sub).forSystemTime({ kind: "all" })).toThrow(
      "forSystemTime() applies to a table source",
    )
  })
})

describe("limit and offset that are allowed", () => {
  it("0 is a limit and an offset", () => {
    expectSql((r) => r.selectFrom("events").select("id").orderBy("id").limit(0).offset(0), {
      pg: ['SELECT "id" FROM "events" ORDER BY "id" ASC LIMIT $1 OFFSET $2', [0, 0]],
      mysql: ["SELECT `id` FROM `events` ORDER BY `id` ASC LIMIT ? OFFSET ?", [0, 0]],
      sqlite: ['SELECT "id" FROM "events" ORDER BY "id" ASC LIMIT ? OFFSET ?', [0, 0]],
      mssql: ["SELECT TOP (@p0) [id] FROM [events] ORDER BY [id] ASC", [0]],
    })
  })

  it("SQL Server gets no FETCH NEXT 0, which it refuses", () => {
    const events = () => roots.mssql.selectFrom("events").select("id")
    expect(events().orderBy("id").limit(0).offset(5).toSQL().sql).toBe(
      "SELECT TOP (@p0) [id] FROM [events] ORDER BY [id] ASC",
    )
    const union = events().union(events()).orderBy("id")
    expect(union.limit(0).toSQL().sql).toBe(
      "SELECT [id] FROM [events] UNION SELECT [id] FROM [events] ORDER BY [id] ASC OFFSET 9223372036854775807 ROWS",
    )
    expect(union.limit(0).offset(5).toSQL().sql).toBe(union.limit(0).toSQL().sql)
  })

  it("an ordinary limit is a parameter", () => {
    expectSql((r) => r.selectFrom("events").select("id").limit(5), {
      pg: ['SELECT "id" FROM "events" LIMIT $1', [5]],
      mysql: ["SELECT `id` FROM `events` LIMIT ?", [5]],
      sqlite: ['SELECT "id" FROM "events" LIMIT ?', [5]],
      mssql: ["SELECT TOP (@p0) [id] FROM [events]", [5]],
    })
  })
})

describe("UPDATE and DELETE limit", () => {
  it.each(bad)("limit(%s) throws on both", (value, shown) => {
    const update = () =>
      writeRoots.mysql
        .update("users")
        .set({ name: "x" })
        .allRows()
        .limit(value as never)
    const del = () =>
      writeRoots.mysql
        .deleteFrom("users")
        .allRows()
        .limit(value as never)
    expect(update).toThrow(`.limit() needs a non-negative integer, got ${shown}`)
    expect(del).toThrow(`.limit() needs a non-negative integer, got ${shown}`)
  })

  it("a limit of 3 still prints", () => {
    expect(writeRoots.mysql.update("users").set({ name: "x" }).allRows().limit(3).toSQL()).toEqual({
      sql: "UPDATE `users` SET `name` = ? LIMIT ?",
      params: ["x", 3],
    })
    expect(writeRoots.mysql.deleteFrom("users").allRows().limit(3).toSQL()).toEqual({
      sql: "DELETE FROM `users` LIMIT ?",
      params: [3],
    })
  })
})

describe("window frame offsets", () => {
  const frame = (type: "preceding" | "following", value: unknown) => ({
    kind: "ROWS" as const,
    start: { type, value: value as number },
  })

  it.each(bad)("an offset of %s throws", (value) => {
    for (const type of ["preceding", "following"] as const) {
      expect(() => count().over({ orderBy: [], frame: frame(type, value) })).toThrow(
        InvalidArgumentError,
      )
      expect(() =>
        roots.pg
          .selectFrom("events")
          .select("id")
          .window("w", { frame: frame(type, value) }),
      ).toThrow(InvalidArgumentError)
    }
  })

  it("an end bound is checked too", () => {
    expect(() =>
      rowNumber().over({
        frame: {
          kind: "ROWS",
          start: { type: "current_row" },
          end: { type: "following", value: -2 },
        },
      }),
    ).toThrow("a window frame FOLLOWING offset needs a non-negative integer, got -2")
  })

  it("whole offsets pass", () => {
    expect(() => count().over({ frame: frame("preceding", 2) })).not.toThrow()
  })
})
