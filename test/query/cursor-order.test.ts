import { describe, expect, it } from "vitest"

import { expectSql, roots } from "./functions-fixture.ts"

describe.each(Object.entries(roots))("cursor() ordering on %s", (_, root) => {
  it("refuses an earlier orderBy", () => {
    const run = () =>
      root
        .selectFrom("events")
        .select("id")
        .orderBy("id")
        .cursor(({ events }) => events.id, { limit: 3 })
    expect(run).toThrow("cursor() sets ORDER BY itself; remove the earlier orderBy()")
  })

  it("accepts clearOrderBy() before it", () => {
    expect(() =>
      root
        .selectFrom("events")
        .select("id")
        .orderBy("id")
        .clearOrderBy()
        .cursor(({ events }) => events.id, { limit: 3 }),
    ).not.toThrow()
  })

  it("a second cursor() refuses the ordering the first one set", () => {
    expect(() =>
      root
        .selectFrom("events")
        .select("id")
        .cursor(({ events }) => events.id, { limit: 3 })
        .cursor(({ events }) => events.id, { after: 3, limit: 3 }),
    ).toThrow("cursor() sets ORDER BY itself")
  })
})

describe("cursor() SQL", () => {
  it("a before page still queries in reverse, and the rows are turned back when read", () => {
    expectSql(
      (r) =>
        r
          .selectFrom("events")
          .select("id")
          .cursor(({ events }) => events.id, { before: 5, limit: 3 }),
      {
        pg: ['SELECT "id" FROM "events" WHERE ("id" < $1) ORDER BY "id" DESC LIMIT $2', [5, 3]],
        mysql: ["SELECT `id` FROM `events` WHERE (`id` < ?) ORDER BY `id` DESC LIMIT ?", [5, 3]],
        sqlite: ['SELECT "id" FROM "events" WHERE ("id" < ?) ORDER BY "id" DESC LIMIT ?', [5, 3]],
        mssql: [
          "SELECT TOP (@p0) [id] FROM [events] WHERE ([id] < @p1) ORDER BY [id] DESC",
          [3, 5],
        ],
      },
    )
  })
})
