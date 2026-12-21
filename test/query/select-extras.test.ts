import { describe, expect, expectTypeOf, it } from "vitest"

import { and } from "../../src/query/expression.ts"
import type { RowOf } from "../../src/query/select.ts"
import { graphTable, values } from "../../src/query/sources.ts"
import { expectSql, roots } from "./functions-fixture.ts"

const q = roots.pg

function typeOnly(_check: () => void): void {}

describe("$if", () => {
  it("applies the change when the condition holds", () => {
    expectSql(
      (r) =>
        r
          .selectFrom("events")
          .select("id")
          .$if(true, (b) => b.select("name").where(({ events }) => events.active.eq(true))),
      {
        pg: ['SELECT "id", "name" FROM "events" WHERE ("active" = $1)', [true]],
        mysql: ["SELECT `id`, `name` FROM `events` WHERE (`active` = ?)", [true]],
        sqlite: ['SELECT "id", "name" FROM "events" WHERE ("active" = ?)', [1]],
        mssql: ["SELECT [id], [name] FROM [events] WHERE ([active] = @p0)", [true]],
      },
    )
  })

  it("leaves the query alone when it does not", () => {
    expectSql(
      (r) =>
        r
          .selectFrom("events")
          .select("id")
          .$if(false, (b) => b.select("name")),
      {
        pg: ['SELECT "id" FROM "events"'],
        mysql: ["SELECT `id` FROM `events`"],
        sqlite: ['SELECT "id" FROM "events"'],
        mssql: ["SELECT [id] FROM [events]"],
      },
    )
  })

  it("makes the added columns optional", () => {
    const query = q
      .selectFrom("events")
      .select("id")
      .$if(Math.random() > 0.5, (b) => b.select("name", "label"))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{
      id: number
      name?: string
      label?: string | null
    }>()
  })

  it("keeps the row type when the change adds no column", () => {
    const query = q
      .selectFrom("events")
      .select("id")
      .$if(true, (b) => b.orderBy("id"))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ id: number }>()
  })

  it("refuses a change to the sources", () => {
    typeOnly(() => {
      q.selectFrom("events")
        .select("id")
        // @ts-expect-error a join would change what the callbacks after it can name
        .$if(true, (b) => b.innerJoin("items", ({ events, items }) => items.eventId.eq(events.id)))
    })
  })
})

describe("cursor", () => {
  it("pages after the last row of a two-key ordering", () => {
    expectSql(
      (r) =>
        r
          .selectFrom("events")
          .select("id")
          .cursor(({ events }) => [events.points.desc(), events.id], {
            after: [10, 5],
            limit: 20,
          }),
      {
        pg: [
          'SELECT "id" FROM "events" WHERE (("points" < $1) OR (("points" = $2) AND ("id" > $3))) ORDER BY "points" DESC, "id" ASC LIMIT $4',
          [10, 10, 5, 20],
        ],
        mysql: [
          "SELECT `id` FROM `events` WHERE ((`points` < ?) OR ((`points` = ?) AND (`id` > ?))) ORDER BY `points` DESC, `id` ASC LIMIT ?",
          [10, 10, 5, 20],
        ],
        sqlite: [
          'SELECT "id" FROM "events" WHERE (("points" < ?) OR (("points" = ?) AND ("id" > ?))) ORDER BY "points" DESC, "id" ASC LIMIT ?',
          [10, 10, 5, 20],
        ],
        mssql: [
          "SELECT TOP (@p0) [id] FROM [events] WHERE (([points] < @p1) OR (([points] = @p2) AND ([id] > @p3))) ORDER BY [points] DESC, [id] ASC",
          [20, 10, 10, 5],
        ],
      },
    )
  })

  it("pages before with the ordering reversed", () => {
    expectSql(
      (r) =>
        r
          .selectFrom("events")
          .select("id")
          .cursor(({ events }) => events.id, { before: 5, limit: 20 }),
      {
        pg: ['SELECT "id" FROM "events" WHERE ("id" < $1) ORDER BY "id" DESC LIMIT $2', [5, 20]],
        mysql: ["SELECT `id` FROM `events` WHERE (`id` < ?) ORDER BY `id` DESC LIMIT ?", [5, 20]],
        sqlite: ['SELECT "id" FROM "events" WHERE ("id" < ?) ORDER BY "id" DESC LIMIT ?', [5, 20]],
        mssql: [
          "SELECT TOP (@p0) [id] FROM [events] WHERE ([id] < @p1) ORDER BY [id] DESC",
          [20, 5],
        ],
      },
    )
  })

  it("the first page has no condition", () => {
    expectSql(
      (r) =>
        r
          .selectFrom("events")
          .select("id")
          .cursor(({ events }) => events.id, { limit: 20 }),
      {
        pg: ['SELECT "id" FROM "events" ORDER BY "id" ASC LIMIT $1', [20]],
        mysql: ["SELECT `id` FROM `events` ORDER BY `id` ASC LIMIT ?", [20]],
        sqlite: ['SELECT "id" FROM "events" ORDER BY "id" ASC LIMIT ?', [20]],
        mssql: ["SELECT TOP (@p0) [id] FROM [events] ORDER BY [id] ASC", [20]],
      },
    )
  })

  it("combines with an earlier where", () => {
    expectSql(
      (r) =>
        r
          .selectFrom("events")
          .select("id")
          .where(({ events }) => events.active.eq(true))
          .cursor(({ events }) => events.id, { after: 7, limit: 5 }),
      {
        pg: [
          'SELECT "id" FROM "events" WHERE (("active" = $1) AND ("id" > $2)) ORDER BY "id" ASC LIMIT $3',
          [true, 7, 5],
        ],
      },
    )
  })

  it("refuses after and before together, a NULL, and a miscounted tuple", () => {
    const query = q.selectFrom("events").select("id")
    expect(() =>
      query.cursor(({ events }) => events.id, { after: 1, before: 2, limit: 1 }),
    ).toThrow("after or before, not both")
    expect(() =>
      query.cursor(({ events }) => events.id, { after: null as never, limit: 1 }),
    ).toThrow("a keyset cannot hold NULL")
    expect(() =>
      query.cursor(({ events }) => [events.id, events.points], { after: [1] as never, limit: 1 }),
    ).toThrow("2 ordering keys but 1 values")
  })

  it("types the values by the keys", () => {
    const query = q.selectFrom("events").select("id")
    query.cursor(({ events }) => [events.name, events.id], { after: ["a", 1], limit: 1 })
    typeOnly(() => {
      // @ts-expect-error the second key is a number
      query.cursor(({ events }) => [events.name, events.id], { after: ["a", "b"], limit: 1 })
      // @ts-expect-error one value per key
      query.cursor(({ events }) => [events.name, events.id], { after: ["a"], limit: 1 })
      // @ts-expect-error a key that can be NULL cannot be a cursor value
      query.cursor(({ events }) => events.label, { after: null, limit: 1 })
    })
  })
})

describe("values", () => {
  const rows = [
    { id: 1, name: "a" },
    { id: 2, name: "b" },
  ] as const

  it("is a source", () => {
    expectSql(
      (r) =>
        r
          .selectFrom(
            values("v", [
              { id: 1, name: "a" },
              { id: 2, name: "b" },
            ]),
          )
          .select("id", "name"),
      {
        pg: [
          'SELECT "id", "name" FROM (VALUES ($1, $2), ($3, $4)) AS "v" ("id", "name")',
          [1, "a", 2, "b"],
        ],
        mysql: [
          "SELECT `id`, `name` FROM (VALUES ROW(?, ?), ROW(?, ?)) AS `v` (`id`, `name`)",
          [1, "a", 2, "b"],
        ],
        sqlite: [
          'SELECT "id", "name" FROM (SELECT column1 AS "id", column2 AS "name" FROM (VALUES (?, ?), (?, ?))) AS "v"',
          [1, "a", 2, "b"],
        ],
        mssql: [
          "SELECT [id], [name] FROM (VALUES (@p0, @p1), (@p2, @p3)) AS [v] ([id], [name])",
          [1, "a", 2, "b"],
        ],
      },
    )
    expect(rows).toHaveLength(2)
  })

  it("joins to a table", () => {
    expectSql(
      (r) =>
        r
          .selectFrom("events")
          .innerJoin(values("v", [{ id: 1 }]), ({ events, v }) => v.id.eq(events.id))
          .select(({ events, v }) => ({ id: v.id, name: events.name })),
      {
        pg: [
          'SELECT "v"."id" AS "id", "events"."name" AS "name" FROM "events" INNER JOIN (VALUES ($1)) AS "v" ("id") ON ("v"."id" = "events"."id")',
          [1],
        ],
      },
    )
  })

  it("writes NULL as NULL and binds the rest", () => {
    expectSql((r) => r.selectFrom(values("v", [{ id: 1, tag: null }])).select("tag"), {
      pg: ['SELECT "tag" FROM (VALUES ($1, NULL)) AS "v" ("id", "tag")', [1]],
    })
  })

  it("types the row from the values", () => {
    const query = q.selectFrom(values("v", [{ id: 1, name: "a", note: null }])).select("id", "name")
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ id: number; name: string }>()
    typeOnly(() => {
      // @ts-expect-error the source has no such column
      q.selectFrom(values("v", [{ id: 1 }])).select("name")
    })
  })

  it("refuses rows that differ in their columns and an empty list", () => {
    expect(() => values("v", [{ id: 1 }, { name: "x" }] as never)).toThrow("row 1 has the columns")
    expect(() => values("v", [] as never)).toThrow("at least one row")
    expect(() => values("v", [{}] as never)).toThrow("at least one column")
  })
})

describe("graphTable", () => {
  const social = (alias: string) =>
    graphTable("social").match`(p:Person)-[:FOLLOWS]->(f:Person) WHERE p.name = ${"Alice"}`
      .columns({ follower: "p.name", followee: "f.name" })
      .as(alias)

  it("is a source", () => {
    const pgSql =
      'SELECT "follower" FROM GRAPH_TABLE ("social" MATCH (p:Person)-[:FOLLOWS]->(f:Person) WHERE p.name = $1 COLUMNS (p.name AS "follower", f.name AS "followee")) AS "g"'
    expectSql((r) => r.selectFrom(social("g")).select("follower"), {
      pg: [pgSql, ["Alice"]],
      mysql: [
        "SELECT `follower` FROM GRAPH_TABLE (`social` MATCH (p:Person)-[:FOLLOWS]->(f:Person) WHERE p.name = ? COLUMNS (p.name AS `follower`, f.name AS `followee`)) AS `g`",
        ["Alice"],
      ],
      sqlite: [
        'SELECT "follower" FROM GRAPH_TABLE ("social" MATCH (p:Person)-[:FOLLOWS]->(f:Person) WHERE p.name = ? COLUMNS (p.name AS "follower", f.name AS "followee")) AS "g"',
        ["Alice"],
      ],
      mssql: { throws: "GRAPH_TABLE" },
    })
  })

  it("types the columns unknown until declared", () => {
    const loose = q.selectFrom(social("g")).select("follower")
    expectTypeOf<RowOf<typeof loose>>().toEqualTypeOf<{ follower: unknown }>()
    const typed = q
      .selectFrom(
        graphTable("social").match`(p:Person)`
          .columns({ follower: "p.name" })
          .typed<{ follower: string }>()
          .as("g"),
      )
      .select("follower")
    expectTypeOf<RowOf<typeof typed>>().toEqualTypeOf<{ follower: string }>()
  })

  it("filters with a predicate on the pattern columns", () => {
    const source = graphTable("social").match`(p:Person)`.columns({ name: "p.name" }).as("g")
    expect(
      q
        .selectFrom(source)
        .select("name")
        .where(({ g }) => g.name.eq("x"))
        .toSQL().sql,
    ).toContain('WHERE ("name" = $1)')
  })
})

describe("withRecursive", () => {
  const counter = (r: typeof q) =>
    r.withRecursive(
      "nums",
      r.selectFrom("events").select(({ events }) => ({ n: events.points })),
      (self) =>
        self
          .selectFrom("nums")
          .select(({ nums }) => ({ n: nums.n.add(1) }))
          .where(({ nums }) => nums.n.lt(10)),
    )

  it("types the CTE from the seed and builds seed UNION ALL step", () => {
    expectSql((r) => counter(r).selectFrom("nums").select("n"), {
      pg: [
        'WITH RECURSIVE "nums" AS (SELECT "points" AS "n" FROM "events" UNION ALL SELECT ("n" + $1) AS "n" FROM "nums" WHERE ("n" < $2)) SELECT "n" FROM "nums"',
        [1, 10],
      ],
      mysql: [
        "WITH RECURSIVE `nums` AS (SELECT `points` AS `n` FROM `events` UNION ALL SELECT (`n` + ?) AS `n` FROM `nums` WHERE (`n` < ?)) SELECT `n` FROM `nums`",
        [1, 10],
      ],
      sqlite: [
        'WITH RECURSIVE "nums" AS (SELECT "points" AS "n" FROM "events" UNION ALL SELECT ("n" + ?) AS "n" FROM "nums" WHERE ("n" < ?)) SELECT "n" FROM "nums"',
        [1, 10],
      ],
      mssql: [
        "WITH [nums] AS (SELECT [points] AS [n] FROM [events] UNION ALL SELECT ([n] + @p0) AS [n] FROM [nums] WHERE ([n] < @p1)) SELECT [n] FROM [nums]",
        [1, 10],
      ],
    })
    const query = counter(q).selectFrom("nums").select("n")
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ n: number }>()
  })

  it("UNION instead of UNION ALL on request", () => {
    expectSql(
      (r) =>
        r
          .withRecursive(
            "nums",
            r.selectFrom("events").select(({ events }) => ({ n: events.points })),
            (self) => self.selectFrom("nums").select("n"),
            { distinct: true },
          )
          .selectFrom("nums")
          .select("n"),
      {
        pg: [
          'WITH RECURSIVE "nums" AS (SELECT "points" AS "n" FROM "events" UNION SELECT "n" FROM "nums") SELECT "n" FROM "nums"',
        ],
      },
    )
  })

  it("is available on a SELECT too", () => {
    const query = q
      .selectFrom("events")
      .withRecursive(
        "chain",
        q.selectFrom("events").select(({ events }) => ({ id: events.id })),
        (self) => self.selectFrom("chain").select("id"),
      )
      .select("id")
    expect(query.toSQL().sql).toMatch(/^WITH RECURSIVE "chain" AS \(/)
  })

  it("refuses a step that selects other columns", () => {
    typeOnly(() => {
      q.withRecursive(
        "nums",
        q.selectFrom("events").select(({ events }) => ({ n: events.points })),
        // @ts-expect-error the step must select the seed's columns
        (self) => self.selectFrom("nums").select(({ nums }) => ({ m: nums.n })),
      )
    })
  })

  it("composes with and()", () => {
    expect(and().node.type).toBe("literal")
  })
})
