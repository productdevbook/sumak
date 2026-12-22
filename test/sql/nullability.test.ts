import type { PGlite } from "@electric-sql/pglite"
import fc from "fast-check"
import { beforeAll, describe, expect, it } from "vitest"

import { sharedPglite } from "../integration/shared-pglite.ts"
import { describerOn } from "./describe-on-pglite.ts"
import type { Describer } from "./describe-on-pglite.ts"
import { schema } from "./fixture-schema.ts"

let pg: PGlite
let on: Describer

beforeAll(async () => {
  pg = await sharedPglite()
  on = await describerOn(pg, schema)
}, 60_000)

/** The result columns that may be null. */
const nullable = async (text: string) =>
  (await on.describe(text)).columns.filter((column) => column.nullable).map(({ name }) => name)

describe("a result column that cannot be null", () => {
  it.each([
    ["a NOT NULL column", "SELECT id AS a, age AS n FROM users"],
    [
      "a column of the kept side of an outer join",
      "SELECT u.id AS a, o.total AS n FROM users u LEFT JOIN orders o ON o.user_id = u.id",
    ],
    [
      "a column of the kept side of a right join",
      "SELECT o.total AS a, u.id AS n FROM users u RIGHT JOIN orders o ON o.user_id = u.id",
    ],
    [
      "a column of an inner join",
      "SELECT u.id AS a, o.total AS b, o.note AS n FROM users u JOIN orders o ON o.user_id = u.id",
    ],
    [
      "a column joined inside the kept side",
      "SELECT u.id AS a, o.id AS b, p.id AS n FROM users u JOIN orders o ON true LEFT JOIN users p ON false",
    ],
    ["the column of USING", "SELECT id AS a, note AS n FROM users FULL JOIN orders USING (id)"],
    ["count", "SELECT count(*) AS a, count(age) AS b, sum(total) AS n FROM users, orders"],
    ["count over a window", "SELECT count(*) OVER () AS a, max(age) OVER () AS n FROM users"],
    [
      "coalesce that ends in a proven value",
      "SELECT coalesce(age, 0) AS a, coalesce(age, id) AS b, coalesce(age, points) AS n FROM users",
    ],
    ["a constant", "SELECT 1 AS a, 'x' AS b, NULL::int AS n"],
    ["a grouped column", "SELECT id AS a, age AS n FROM users GROUP BY id, age"],
    ["a column of a view", "SELECT id AS a, age AS n FROM people"],
    ["a column of a subquery", "SELECT a, n FROM (SELECT id AS a, age AS n FROM users) s"],
    ["a column of a CTE", "WITH s AS (SELECT id AS a, age AS n FROM users) SELECT * FROM s"],
    [
      "a column of a CTE that writes",
      "WITH s AS (DELETE FROM users WHERE false RETURNING id AS a, age AS n) SELECT * FROM s",
    ],
    [
      "a column proven in every branch of a set operation",
      "SELECT id AS a, id AS n FROM users UNION ALL SELECT total, NULL FROM orders",
    ],
    ["a RETURNING column", "UPDATE users SET age = 1 WHERE false RETURNING id AS a, age AS n"],
  ])("is %s", async (_, text) => {
    expect(await nullable(text)).toEqual(["n"])
  })

  it("is only the action of a MERGE", async () => {
    expect(
      await nullable(`MERGE INTO users u USING orders o ON u.id = o.user_id
        WHEN MATCHED THEN UPDATE SET age = 1
        WHEN NOT MATCHED BY SOURCE THEN DELETE
        RETURNING merge_action() AS action, u.id AS id, o.id AS source`),
    ).toEqual(["id", "source"])
  })

  it.each([
    [
      "both sides of a full join",
      "SELECT u.id AS a, o.id AS b FROM users u FULL JOIN orders o ON o.id = u.id",
    ],
    [
      "a view on the dropped side",
      "SELECT p.id AS a FROM users u LEFT JOIN people p ON p.id = u.id",
    ],
    [
      "a constant on the dropped side",
      "SELECT s.one AS a FROM users u LEFT JOIN (SELECT 1 AS one) s ON false",
    ],
    [
      "the column of a full join's USING that one side has null",
      "SELECT id AS a FROM (SELECT age AS id FROM users) s FULL JOIN orders USING (id)",
    ],
    ["ROLLUP", "SELECT id AS a, active AS b FROM users GROUP BY ROLLUP (id, active)"],
    [
      "GROUPING SETS",
      "SELECT id AS a, active AS b FROM users GROUP BY GROUPING SETS ((id), (active))",
    ],
    [
      "the column of USING where one side may hold a null",
      "SELECT id AS a FROM users FULL JOIN (SELECT age AS id FROM users) s USING (id)",
    ],
    [
      "a view that is written, whose trigger may return any row",
      "UPDATE people SET age = 1 WHERE false RETURNING id AS a",
    ],
    ["a scalar subquery", "SELECT (SELECT id FROM users LIMIT 1) AS a"],
    ["old and new", "UPDATE users SET age = 1 WHERE false RETURNING old.id AS a, new.id AS b"],
    ["a function", "SELECT lower(full_name) AS a FROM users"],
  ])("is never %s", async (_, text) => {
    const { columns } = await on.describe(text)
    expect(columns.map((column) => column.nullable)).toEqual(columns.map(() => true))
  })
})

describe("AS name! and AS name?", () => {
  it("override the proof, and the database and the row see the bare name", async () => {
    const described = await on.describe(
      'SELECT sum(total) AS "spent!", id AS "id?" FROM orders GROUP BY id ORDER BY "spent!"',
    )
    expect(described.report.sql).toBe(
      'SELECT sum(total) AS "spent", id AS "id" FROM orders GROUP BY id ORDER BY "spent"',
    )
    expect(
      described.columns.map(({ name, nullable, required }) => [name, nullable, required]),
    ).toEqual([
      ["spent", false, true],
      ["id", true, false],
    ])
  })

  it("must name a result column", async () => {
    expect(await on.problem('SELECT s.x AS y FROM (SELECT 1 AS "x!") s')).toMatchObject({
      message: "x is marked, but no result column has this name",
    })
  })
})

const alias = fc.constantFrom("a", "b", "c")
const column = fc.tuple(alias, fc.constantFrom("id", "maybe")).map(([t, c]) => `${t}.${c}`)
const value = fc.oneof(
  { weight: 6, arbitrary: column },
  { weight: 1, arbitrary: fc.constantFrom("7", "NULL::int") },
  { weight: 2, arbitrary: fc.tuple(column, column).map(([x, y]) => `coalesce(${x}, ${y})`) },
)
const joinKind = fc.constantFrom("JOIN", "LEFT JOIN", "RIGHT JOIN", "FULL JOIN")
const relation = fc.constantFrom(
  "np_left",
  "np_right",
  "np_view",
  "(SELECT maybe AS id, id AS maybe FROM np_right)",
  "(SELECT l.id, r.id AS maybe FROM np_left l LEFT JOIN np_right r ON l.id = r.id)",
)
const from = fc
  .tuple(relation, joinKind, relation, joinKind, relation)
  .map(([a, j1, b, j2, c]) => `${a} a ${j1} ${b} b ON a.id = b.id ${j2} ${c} c ON b.id = c.maybe`)

const plain = fc
  .tuple(value, value, value, from)
  .map(([x, y, z, tables]) => `SELECT ${x} AS c0, ${y} AS c1, ${z} AS c2 FROM ${tables}`)
const grouped = fc
  .tuple(column, column, from, fc.constantFrom("", "ROLLUP", "CUBE"))
  .map(
    ([x, y, tables, sets]) =>
      `SELECT ${x} AS c0, ${y} AS c1, count(${x}) AS c2 FROM ${tables} GROUP BY ${sets}(${x}, ${y})`,
  )
const body = fc.oneof(
  plain,
  grouped,
  fc.tuple(plain, plain).map(([x, y]) => `(${x}) UNION ALL (${y})`),
)
const statement = fc.oneof(
  body,
  body.map((inner) => `SELECT * FROM (${inner}) s`),
  body.map((inner) => `WITH s AS (${inner}) SELECT s.* FROM np_left l LEFT JOIN s ON s.c0 = l.id`),
  body.map((inner) => `SELECT t.* FROM (${inner}) s RIGHT JOIN (${inner}) t ON s.c1 = t.c1`),
)

describe("a column typed without null", () => {
  it("never holds one, whatever the query and the data", async () => {
    const small = fc.integer({ min: 0, max: 3 })
    const rows = fc.array(fc.tuple(small, fc.option(small)), { maxLength: 4 })
    await pg.exec(`
      CREATE TABLE np_left (id int NOT NULL, maybe int);
      CREATE TABLE np_right (id int NOT NULL, maybe int);
      CREATE VIEW np_view AS SELECT l.id, r.maybe FROM np_left l JOIN np_right r ON l.id = r.id;`)
    const fill = async (table: string, data: readonly (readonly [number, number | null])[]) => {
      await pg.exec(`TRUNCATE ${table}`)
      for (const row of data) await pg.query(`INSERT INTO ${table} VALUES ($1, $2)`, [...row])
    }
    let proven = 0
    await fc.assert(
      fc.asyncProperty(statement, rows, rows, async (text, left, right) => {
        const { report, columns } = await on.describe(text)
        const typed = columns.filter((c) => !c.nullable).map((c) => c.name)
        proven += typed.length
        await fill("np_left", left)
        await fill("np_right", right)
        const result = await pg.query<Record<string, unknown>>(report.sql)
        for (const row of result.rows) {
          for (const name of typed) expect(row[name]).not.toBeNull()
        }
      }),
      { numRuns: 200 },
    )
    expect(proven).toBeGreaterThan(20)
  }, 120_000)
})
