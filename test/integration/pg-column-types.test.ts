import { PGlite } from "@electric-sql/pglite"
import { citext as citextExtension } from "@electric-sql/pglite/contrib/citext"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { generateSchemaCode, introspectPg } from "../../src/introspect/index.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { bigint, integer, serial, text, timestamp, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import {
  cidr,
  citext,
  daterange,
  inet,
  int4range,
  int8range,
  macaddr,
  numrange,
  tsrange,
  tstzrange,
  tsvector,
} from "../../src/schema/pg-types.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    pt_things: {
      id: serial().primaryKey(),
      tagList: text().notNull().array(),
      scoreGrid: integer().array(2),
      bigIds: bigint().array(),
      seenAt: timestamptz().array(),
      localAt: timestamp().array(),
      homeAddr: inet(),
      homeNet: cidr(),
      nicMac: macaddr(),
      searchDoc: tsvector(),
      loginName: citext(),
      intSpan: int4range(),
      bigSpan: int8range(),
      numSpan: numrange(),
      tsSpan: tsrange(),
      tstzSpan: tstzrange(),
      daySpan: daterange(),
      altNames: citext().array(),
    },
  },
})

let pg: PGlite

beforeAll(async () => {
  pg = new PGlite({ extensions: { citext: citextExtension } })
  await pg.exec("CREATE EXTENSION citext")
  for (const q of generateDDL(sumak({ dialect: pgDialect(), schema }))) await pg.exec(q.sql)
})

afterAll(async () => {
  await pg?.close()
})

const db = () => sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })

describe("PostgreSQL column types on PGlite", () => {
  it("each type decodes to its documented JavaScript type, under database names", async () => {
    const written = {
      tagList: ["a", "b c", 'q"x', "NULL", "{x}"],
      scoreGrid: [
        [1, 2],
        [3, 4],
      ],
      bigIds: [1n, 9007199254740993n],
      seenAt: [new Date("2024-01-02T03:04:05.000Z")],
      localAt: [new Date("2024-01-02T03:04:05.000Z")],
      homeAddr: "192.168.0.1/24",
      homeNet: "10.0.0.0/8",
      nicMac: "08:00:2b:01:02:03",
      searchDoc: "'a' 'b'",
      loginName: "AbC",
      intSpan: "[1,5)",
      bigSpan: "[1,5)",
      numSpan: "[1.5,2.5)",
      tsSpan: '["2024-01-01 00:00:00","2024-02-01 00:00:00")',
      tstzSpan: '["2024-01-01 00:00:00+00","2024-02-01 00:00:00+00")',
      daySpan: "[2024-01-01,2024-02-01)",
    }
    const row = await db().insertInto("pt_things").values(written).returningAll().one()
    expect(row).toEqual({ id: expect.any(Number), ...written, altNames: null })
    const names = await pg.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'pt_things' ORDER BY ordinal_position",
    )
    expect(names.rows.map((r) => r.column_name).slice(0, 4)).toEqual([
      "id",
      "tag_list",
      "score_grid",
      "big_ids",
    ])
  })

  it("an array of an extension type is read from the text PostgreSQL prints", async () => {
    await pg.exec("UPDATE pt_things SET alt_names = '{Xy,\"z W\",NULL}' WHERE tag_list[1] = 'a'")
    const row = await db()
      .selectFrom("pt_things")
      .select("altNames")
      .where(({ pt_things }) => pt_things.homeAddr.eq("192.168.0.1/24"))
      .one()
    expect(row.altNames).toEqual(["Xy", "z W", null])
  })

  it("an array is a parameter of a comparison and an ANY()", async () => {
    const found = await db()
      .selectFrom("pt_things")
      .select("tagList")
      .where(({ pt_things }) => pt_things.tagList.eq(["a", "b c", 'q"x', "NULL", "{x}"]))
      .many()
    expect(found).toHaveLength(1)
  })

  it("null elements and null columns come back as null", async () => {
    const row = await db()
      .insertInto("pt_things")
      .values({ tagList: [], scoreGrid: [[1], [2]], bigIds: null })
      .returning("tagList", "bigIds", "scoreGrid")
      .one()
    expect(row).toEqual({ tagList: [], bigIds: null, scoreGrid: [[1], [2]] })
  })

  it("integer[][] accepts a one-dimensional value: the dimensions are documentation", async () => {
    const row = await db()
      .insertInto("pt_things")
      .values({ tagList: ["z"], scoreGrid: [1, 2, 3] as never })
      .returning("scoreGrid")
      .one()
    expect(row.scoreGrid).toEqual([1, 2, 3])
    const dims = await pg.query<{ attndims: number }>(
      "SELECT attndims FROM pg_attribute WHERE attrelid = 'pt_things'::regclass AND attname = 'score_grid'",
    )
    expect(dims.rows[0]!.attndims).toBe(2)
  })
})

describe("introspection and live diff of the types", () => {
  it("reads _int4 back as integer with its dimensions, and the new types by name", async () => {
    const live = await introspectPg(pgliteDriver(pg))
    const table = live.tables.find((t) => t.name === "pt_things")!
    const col = (name: string) => table.columns.find((c) => c.name === name)!
    expect(col("tag_list")).toMatchObject({ dataType: "text", arrayDims: 1, nullable: false })
    expect(col("score_grid")).toMatchObject({ dataType: "integer", arrayDims: 2 })
    expect(col("big_ids")).toMatchObject({ dataType: "bigint", arrayDims: 1 })
    expect(col("alt_names")).toMatchObject({ dataType: "citext", arrayDims: 1 })
    expect(col("home_addr")).toMatchObject({ dataType: "inet" })
    expect(col("login_name")).toMatchObject({ dataType: "citext" })
    expect(col("tstz_span")).toMatchObject({ dataType: "tstzrange" })
    expect(col("id").arrayDims).toBeUndefined()
    for (const c of table.columns) expect(c.customType, c.name).toBeUndefined()
  })

  it("the generated code uses the factories of sumak/pg and .array()", async () => {
    const code = generateSchemaCode(await introspectPg(pgliteDriver(pg)))
    expect(code).toContain('from "sumak/pg"')
    expect(code).toContain("tagList: text().notNull().array()")
    expect(code).toContain("scoreGrid: integer().array(2)")
    expect(code).toContain("homeAddr: inet()")
    expect(code).not.toContain("_int4")
    expect(code).not.toContain("customType")
  })

  it("a type with no factory becomes a customType, once, never a name sumak lacks", async () => {
    await pg.exec(
      "CREATE TABLE pt_odd (id serial PRIMARY KEY, cost money NOT NULL, spot point, costs money[])",
    )
    const code = generateSchemaCode(await introspectPg(pgliteDriver(pg)))
    expect(code).toMatch(/import \{[^}]*\bcustomType\b[^}]*\} from "sumak"/)
    expect(code).toContain(
      'const money = customType<{ data: string }>({ dataType: { pg: "money" } })',
    )
    expect(code).toContain(
      'const point = customType<{ data: string }>({ dataType: { pg: "point" } })',
    )
    expect(code.match(/const money = /g)).toHaveLength(1)
    expect(code).toContain("cost: money().notNull()")
    expect(code).toContain("costs: money().array()")
    expect(code).not.toMatch(/\b_money\b/)
    await pg.exec("DROP TABLE pt_odd")
  })

  it("the schema that made the tables is no step; other dimensions are an ALTER that applies", async () => {
    const live = await readLiveSchema(db(), schema)
    expect(diffSchemas(live.before, schema)).toEqual([])

    const flatter = defineSchema({
      casing: "snake_case",
      tables: { pt_things: { id: serial().primaryKey(), scoreGrid: integer().array() } },
    })
    const lived = await readLiveSchema(db(), flatter, {})
    const steps = diffSchemas(lived.before, flatter, { allowDestructive: "ignore" })
    expect(steps).toHaveLength(1)

    const wider = defineSchema({
      casing: "snake_case",
      tables: {
        pt_things: { id: serial().primaryKey(), scoreGrid: integer().array(3) },
      },
    })
    const l2 = await readLiveSchema(db(), wider)
    const plan = diffSchemas(l2.before, wider, { allowDestructive: "ignore" })
    expect(plan).toHaveLength(1)
    await applyMigration(db(), l2.before as never, wider as never, { allowDestructive: "ignore" })
    const dims = await pg.query<{ attndims: number }>(
      "SELECT attndims FROM pg_attribute WHERE attrelid = 'pt_things'::regclass AND attname = 'score_grid'",
    )
    expect(dims.rows[0]!.attndims).toBe(3)
  })
})
