import { beforeAll, describe, expect, it } from "vitest"

import { emitProblem, emitTypes, emitUntyped } from "../../src/sql/emit-types.ts"
import { pgSqlFiles } from "../../src/sql/pg/index.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import { describerOn } from "./describe-on-pglite.ts"
import type { Describer } from "./describe-on-pglite.ts"
import { schema } from "./fixture-schema.ts"

let on: Describer

beforeAll(async () => {
  on = await describerOn(await sharedPglite(), schema)
}, 60_000)

const typesOf = async (text: string) =>
  Object.fromEntries((await on.source(text)).columns.map((column) => [column.name, column.type]))

describe("the type of a result column", () => {
  it("is the column of the schema it reads, by its key", async () => {
    expect(await typesOf('SELECT u.id, full_name AS "n", mood FROM users u')).toEqual({
      id: { table: "users", column: "id" },
      n: { table: "users", column: "fullName" },
      mood: { table: "users", column: "mood" },
    })
  })

  it("is that column through a view, a subquery and a common table expression too", async () => {
    const id = { table: "users", column: "id" }
    expect(await typesOf("SELECT id FROM people")).toEqual({ id })
    expect(await typesOf("SELECT id FROM (SELECT id FROM users) s")).toEqual({ id })
    expect(await typesOf("WITH s AS (SELECT id FROM users) SELECT id FROM s")).toEqual({ id })
  })

  it("is that column in RETURNING", async () => {
    expect(await typesOf("DELETE FROM users WHERE id = 1 RETURNING full_name")).toEqual({
      full_name: { table: "users", column: "fullName" },
    })
  })

  it("is the default of its database type when no column is behind it", async () => {
    const types =
      await typesOf(`SELECT 1 AS i, 1::bigint AS b, 1.5 AS n, 1.5::float8 AS f, 'x' AS s,
      now() AS t, current_date AS d, '{}'::jsonb AS j, ''::bytea AS r, gen_random_uuid() AS u,
      true AS ok, ARRAY['a'] AS a, interval '1 day' AS iv, int4range(1, 2) AS rg`)
    const codec = (name: string, array = false) => ({ codec: name, array })
    expect(types).toEqual({
      i: codec("number"),
      b: codec("bigint"),
      n: codec("numeric"),
      f: codec("number"),
      s: codec("string"),
      t: codec("timestamp"),
      d: codec("date"),
      j: codec("json"),
      r: codec("bytes"),
      u: codec("uuid"),
      ok: codec("boolean"),
      a: codec("string", true),
      iv: codec("string"),
      rg: codec("string"),
    })
  })

  it("is what @column says where that agrees with the database", async () => {
    expect(
      await typesOf(
        "-- @column spent number\n-- @column who users.fullName\nSELECT sum(total) AS spent, max('a') AS who FROM orders",
      ),
    ).toEqual({
      spent: { codec: "bigint:number", array: false },
      who: { table: "users", column: "fullName" },
    })
  })

  it("must be declared when sumak does not know the database type", async () => {
    expect(await on.problem("SELECT point(1, 2) AS p")).toEqual({
      message:
        "the result column p has the type point, which sumak does not know; declare it: -- @column p type",
      at: "p",
    })
    expect(await typesOf("-- @column p string\nSELECT point(1, 2) AS p")).toEqual({
      p: { codec: "string", array: false },
    })
  })
})

describe("the type of a parameter", () => {
  it("is what PostgreSQL infers", async () => {
    const { params, sql, bind } = await on.source(
      "SELECT id FROM users WHERE full_name = :name AND age > :age AND mood = :mood AND id = ANY(:ids) AND age < :age",
    )
    expect(params).toEqual([
      { name: "name", type: { codec: "string", array: false }, nullable: false },
      { name: "age", type: { codec: "number", array: false }, nullable: false },
      { name: "mood", type: { codec: "string", array: false }, nullable: false },
      { name: "ids", type: { codec: "number", array: true }, nullable: false },
    ])
    expect(sql).toBe(
      "SELECT id FROM users WHERE full_name = $1 AND age > $2 AND mood = $3 AND id = ANY($4) AND age < $2",
    )
    expect(bind).toEqual([0, 1, 2, 3])
  })

  it("must be declared where PostgreSQL cannot tell, and is then written as a cast", async () => {
    expect(await on.problem("SELECT 1 AS one WHERE :x IS NULL")).toEqual({
      message: "PostgreSQL cannot tell the type of :x; declare it: -- @param x type",
      at: "x",
    })
    const { sql, params } = await on.source(
      "-- @param x string null\nSELECT 1 AS one WHERE :x IS NULL",
    )
    expect(sql).toBe("SELECT 1 AS one WHERE $1::text IS NULL")
    expect(params).toEqual([{ name: "x", type: { codec: "string", array: false }, nullable: true }])
  })

  it("keeps every letter of a char(n) in that cast", async () => {
    const { sql } = await on.source("-- @param code users.code\nSELECT :code IS NULL AS missing")
    expect(sql).toBe("SELECT $1::bpchar IS NULL AS missing")
  })

  it("is cast before it is subscripted", async () => {
    const { sql, columns } = await on.source("-- @param tags string[]\nSELECT :tags[1] AS tag")
    expect(sql).toBe("SELECT ($1::text[])[1] AS tag")
    expect(columns).toEqual([{ name: "tag", type: { codec: "string", array: false } }])
  })

  it("is the column @param names, by its key or its database name", async () => {
    for (const path of ["users.fullName", "users.full_name"]) {
      const { params } = await on.source(
        `-- @param name ${path}\nSELECT id FROM users WHERE full_name = :name`,
      )
      expect(params[0]!.type).toEqual({ table: "users", column: "fullName" })
    }
  })

  it("is refused where the declaration contradicts the database", async () => {
    expect(
      await on.problem("-- @param id string\nSELECT full_name FROM users WHERE id = :id"),
    ).toEqual({ message: "id is declared string, but the database reports int4", at: "string" })
  })

  it("is refused where the declared column does not exist", async () => {
    expect(await on.problem("-- @param id nope.id\nSELECT 1 AS one WHERE 1 = :id")).toEqual({
      message: "the schema has no table nope",
      at: "nope.id",
    })
    expect(await on.problem("-- @param id users.nope\nSELECT 1 AS one WHERE 1 = :id")).toEqual({
      message: "the table users has no column nope",
      at: "users.nope",
    })
  })
})

describe("the place of an error", () => {
  it.each([
    ["SELECT nmae FROM users", 'column "nmae" does not exist', "nmae"],
    ["-- about\n\nSELECT id\nFROM usrs", 'relation "usrs" does not exist', "usrs"],
    ["SELECT 'ığ😀' AS a, nmae FROM users", 'column "nmae" does not exist', "nmae"],
    ['SELECT :aaaaaaaa::int AS "x!", nmae FROM users', 'column "nmae" does not exist', "nmae"],
    ["SELECT id FROM users WHERE", "syntax error at end of input", "WHERE"],
  ])("of %j is where PostgreSQL says", async (text, message, at) => {
    expect(await on.problem(text)).toEqual({ message, at })
  })

  it("is the column for a result without a name of its own", async () => {
    expect(await on.problem("SELECT id, 1 + 2 FROM users")).toEqual({
      message: "this result column has no name; write AS name after it",
      at: "2",
    })
    expect(await on.problem("SELECT u.id, o.id FROM users u, orders o")).toEqual({
      message: "two result columns are named id; give one another name with AS",
      at: "id",
    })
  })

  it("is the header line for a column that is not there", async () => {
    expect(await on.problem("-- @column spnt number\nSELECT 1 AS spent")).toEqual({
      message: "@column spnt: no result column has this name",
      at: "spnt",
    })
  })

  it("leaves the database usable", async () => {
    await expect(on.problem("SELECT nmae FROM users")).resolves.toBeDefined()
    await expect(on.source("SELECT id FROM users")).resolves.toMatchObject({ tables: ["users"] })
  })
})

describe("the describing database", () => {
  const options = { schema: { tables: {}, ddl: [] }, flavor: "mysql", id: "0" } as const

  it("must be a PostgreSQL whose query trees sumak knows", async () => {
    let closed = 0
    class Older {
      query = async () => ({ rows: [{ number: "180004" }] })
      exec = async () => []
      close = async () => {
        closed++
      }
    }
    await expect(
      pgSqlFiles.open({ ...options, load: async () => ({ PGlite: Older }) }),
    ).rejects.toMatchObject({
      option: "dialect",
      message:
        "this version of sumak reads the queries of PostgreSQL 19, and the installed @electric-sql/pglite is PostgreSQL 18",
    })
    expect(closed).toBe(1)
  })

  it("is the installed one", () => {
    expect(on.engine.version).toMatch(/^PostgreSQL 19\d{4}$/)
  })

  it("must be installed", async () => {
    const load = () => Promise.reject(new Error("not found"))
    await expect(pgSqlFiles.open({ ...options, load })).rejects.toMatchObject({
      option: "dialect",
      message: expect.stringContaining("add it to devDependencies (not found)"),
    })
  })
})

const SCHEMA = { path: "./schema.js", name: "schema" }

describe("the TypeScript of a file", () => {
  const text =
    'SELECT u.id, u.full_name AS "label", count(*) AS n FROM users u WHERE u.active = :active OR :active GROUP BY u.id, u.full_name ORDER BY n'

  it("names the schema, the parameters and the row", async () => {
    expect(emitTypes(await on.describe(text), SCHEMA).text)
      .toBe(`import type { SqlColumnValue, SqlFile } from "sumak/sql"
type Schema = typeof import("./schema.js").schema
export interface Params {
  active: boolean
}
export interface Row {
  id: SqlColumnValue<Schema, "users", "id">
  label: SqlColumnValue<Schema, "users", "fullName">
  n: bigint
}
declare const query: SqlFile<Params, Row, "pg">
export default query
declare const params: Params
params.active
declare const row: Row
row.n
`)
  })

  it("maps every use of a name to its place, in order", async () => {
    const { text: virtual, mappings } = emitTypes(await on.describe(text), SCHEMA)
    const verbatim = mappings
      .filter(([, , , , kind]) => kind === 0)
      .map(([at, length, start, sourceLength]) => [
        virtual.slice(at, at + length),
        text.slice(start, start + sourceLength),
        start,
      ])
    expect(verbatim).toEqual([
      ["active", "active", text.indexOf(":active") + 1],
      ["label", "label", text.indexOf("label")],
      ["n", "n", text.indexOf("AS n") + 3],
      ["active", "active", text.lastIndexOf(":active") + 1],
      ["n", "n", text.length - 1],
    ])
    const atoms = mappings.filter(([, , , , kind]) => kind === 1)
    expect(atoms.map(([, , start, length]) => text.slice(start, start + length))).toEqual(["id"])
    for (let i = 1; i < mappings.length; i++) {
      expect(mappings[i]![0]).toBeGreaterThanOrEqual(mappings[i - 1]![0] + mappings[i - 1]![1])
    }
  })

  it("writes nulls, enums, arrays and names that are no identifier", async () => {
    const { text: virtual } = emitTypes(
      await on.describe(
        "-- @param tags string[] null\nSELECT 'calm'::mood AS \"a b\", NULL::int AS n, ARRAY[1] AS list WHERE 'a' = ANY(:tags)",
      ),
      SCHEMA,
    )
    expect(virtual).toContain("  tags: readonly (string)[] | null\n")
    expect(virtual).toContain('  "a b": "calm" | "loud"\n')
    expect(virtual).toContain("  n: number | null\n")
    expect(virtual).toContain("  list: (number | null)[] | null\n")
  })

  it("has no row for a statement that returns none", async () => {
    const { text: virtual } = emitTypes(await on.describe("DELETE FROM users WHERE id = 1"), SCHEMA)
    expect(virtual).toContain("export type Row = never\n")
  })

  it("is a type error at the place of a problem", () => {
    const source = "SELECT nmae"
    const { text: virtual, mappings } = emitProblem(
      { message: 'column "nmae"\ndoes not exist', span: { start: 7, end: 11 } },
      source,
    )
    expect(virtual.split("\n")[0]).toBe(
      'export const sumak_sql_error: "column nmae does not exist" = ""',
    )
    expect(mappings).toEqual([["export const ".length, "sumak_sql_error".length, 7, 4, 1]])
  })

  it("is untyped without a schema", () => {
    expect(emitUntyped().mappings).toEqual([])
    expect(emitUntyped().text).toContain("=> SqlFileQuery<any>")
  })
})
