import type { PGlite } from "@electric-sql/pglite"
import { beforeAll, beforeEach, describe, expect, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { NotFoundError } from "../../src/driver/execute.ts"
import type { QueryEvent } from "../../src/driver/types.ts"
import { InvalidConfigError, InvalidParameterError, ResultDecodeError } from "../../src/errors.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sqlFile } from "../../src/sql.ts"
import type { SqlColumnValue, SqlFileQuery, SqlParamValue } from "../../src/sql.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import { describerOn } from "./describe-on-pglite.ts"
import type { Describer } from "./describe-on-pglite.ts"
import { schema } from "./fixture-schema.ts"

let pg: PGlite
let on: Describer
const events: QueryEvent[] = []
const connect = () =>
  sumak({
    dialect: pgDialect(),
    schema,
    driver: pgliteDriver(pg),
    onQuery: (event) => {
      events.push(event)
    },
  })
let db: ReturnType<typeof connect>

beforeAll(async () => {
  pg = await sharedPglite()
  on = await describerOn(pg, schema)
  await pg.exec(`
    INSERT INTO users (full_name, active, age, mood, balance, points, token, joined, born, data) VALUES
      ('Ada', true, 36, 'calm', 12.50, 9007199254740993, '6f1ed002-ab59-4ff1-a3d7-3e4c4d5f1d11',
       '2026-01-02T03:04:05Z', '1990-02-03', '{"theme":"dark"}'),
      ('Bob', false, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    INSERT INTO orders (user_id, total) VALUES (1, 10), (1, 32)`)
  db = connect()
}, 60_000)

beforeEach(() => {
  events.length = 0
})

const compile = async <P, R>(text: string, path?: string) =>
  sqlFile<P, R, "pg">(await on.source(text, path))

describe("a SQL file", () => {
  it("binds its parameters and decodes its rows as the builder does", async () => {
    const query = await compile<{ name: string }, Record<string, unknown>>(
      "SELECT id, full_name, mood, balance, points, joined, born, data FROM users WHERE full_name = :name",
    )
    const built = await db
      .selectFrom("users")
      .select("mood", "balance", "points", "joined", "born", "data")
      .where(({ users }) => users.fullName.eq("Ada"))
      .many()
    expect(await query(db, { name: "Ada" }).many()).toEqual([
      { id: 1, full_name: "Ada", ...built[0]! },
    ])
    expect(built[0]!.points).toBe(9_007_199_254_740_993n)
  })

  it("prints the statement and its values", async () => {
    const query = await compile<{ ids: readonly number[]; age: number }, { id: number }>(
      "SELECT id FROM users WHERE id = ANY(:ids) AND (age > :age OR age = :age)",
    )
    const compiled = query(db, { ids: [1, 2], age: 30 }).toSQL()
    expect(compiled.sql).toBe("SELECT id FROM users WHERE id = ANY($1) AND (age > $2 OR age = $2)")
    expect(compiled.params).toHaveLength(2)
    expect(await query(db, { ids: [1, 2], age: 30 }).many()).toEqual([{ id: 1 }])
  })

  it("runs as one, first and exec", async () => {
    const byId = await compile<{ id: number }, { full_name: string }>(
      "SELECT full_name FROM users WHERE id = :id",
    )
    expect(await byId(db, { id: 2 }).one()).toEqual({ full_name: "Bob" })
    expect(await byId(db, { id: 3 }).first()).toBeNull()
    await expect(byId(db, { id: 3 }).one()).rejects.toThrow(NotFoundError)
    const touch = await compile<Record<never, never>, never>(
      "UPDATE users SET active = active WHERE id = 1",
    )
    expect(await touch(db).exec()).toMatchObject({ affected: 1 })
  })

  it("runs in a transaction", async () => {
    const add = await compile<{ total: number }, { id: number }>(
      "INSERT INTO orders (user_id, total) VALUES (2, :total) RETURNING id",
    )
    const count = await compile<Record<never, never>, { n: bigint }>(
      "SELECT count(*) AS n FROM orders WHERE user_id = 2",
    )
    await expect(
      db.transaction(async (trx) => {
        await add(trx, { total: 5 }).one()
        expect(await count(trx).one()).toEqual({ n: 1n })
        throw new Error("undo")
      }),
    ).rejects.toThrow("undo")
    expect(await count(db).one()).toEqual({ n: 0n })
  })

  it("reads a declared number from a 64-bit sum", async () => {
    const spent = await compile<Record<never, never>, { spent: number }>(
      '-- @column spent number\nSELECT sum(total) AS "spent!" FROM orders WHERE user_id = 1',
    )
    expect(await spent(db).one()).toEqual({ spent: 42 })
  })

  it("throws for a null in a column marked with !", async () => {
    const spent = await compile<{ id: number }, { spent: bigint }>(
      'SELECT sum(total) AS "spent!" FROM orders WHERE user_id = :id',
    )
    await expect(spent(db, { id: 99 }).many()).rejects.toThrow(ResultDecodeError)
    await expect(spent(db, { id: 99 }).many()).rejects.toMatchObject({ column: "spent" })
    expect(await spent(db, { id: 1 }).one()).toEqual({ spent: 42n })
  })

  it("takes null only where the file says so", async () => {
    const strict = await compile<{ id: number | null }, { id: number }>(
      "SELECT id FROM users WHERE id = :id",
    )
    expect(() => strict(db, { id: null })).toThrow(InvalidParameterError)
    expect(() => strict(db, {} as { id: number })).toThrow(
      'parameter "id" of src/query.sql is missing',
    )
    const loose = await compile<{ id: number | null }, { id: number }>(
      "-- @param id number null\nSELECT id FROM users WHERE id = :id",
    )
    expect(await loose(db, { id: null }).many()).toEqual([])
  })

  it("refuses an instance of another dialect or another schema", async () => {
    const query = await compile<Record<never, never>, { id: number }>("SELECT id FROM users")
    const sqlite = sumak({ dialect: sqliteDialect(), schema })
    // @ts-expect-error the file is for PostgreSQL
    expect(() => query(sqlite)).toThrow(InvalidConfigError)
    const other = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { users: { key: integer() } } }),
    })
    expect(() => query(other)).toThrow(/"users\.id"/)
  })

  it("passes the hooks and names the file in query events", async () => {
    const query = await compile<Record<never, never>, { id: number }>(
      "SELECT id FROM users WHERE id = 1",
      "src/users/by [id].sql",
    )
    const seen: string[] = []
    const hooked = connect()
    hooked.hook("query:before", (ctx) => {
      seen.push(`before ${ctx.node.type}`)
    })
    hooked.hook("query:after", (ctx) => {
      seen.push(`after ${ctx.query.sql}`)
    })
    await query(hooked).many()
    expect(seen).toEqual(["before raw", "after SELECT id FROM users WHERE id = 1"])
    expect(events.map((event) => event.label)).toEqual(events.map(() => "src/users/by _id_.sql"))
    expect(events.length).toBeGreaterThan(0)
  })
})

describe("the types of a SQL file", () => {
  it("come from the schema", () => {
    type S = typeof schema
    expectTypeOf<SqlColumnValue<S, "users", "id">>().toEqualTypeOf<number>()
    expectTypeOf<SqlColumnValue<S, "users", "mood">>().toEqualTypeOf<"calm" | "loud">()
    expectTypeOf<SqlColumnValue<S, "users", "data">>().toEqualTypeOf<{ theme: string }>()
    expectTypeOf<SqlParamValue<S, "users", "points">>().toEqualTypeOf<bigint | number>()
  })

  it("ask for parameters only when there are some", () => {
    const source = {
      file: "a.sql",
      dialect: "pg",
      sql: "SELECT 1 AS one",
      bind: [],
      params: [],
      columns: [{ name: "one", type: { codec: "number" } }],
      tables: [],
      opaque: false,
    } as const
    const none = sqlFile<Record<never, never>, { one: number }, "pg">(source)
    const some = sqlFile<{ id: number }, { one: number }, "pg">(source)
    expectTypeOf<Parameters<typeof none>["length"]>().toEqualTypeOf<1>()
    expectTypeOf<Parameters<typeof some>["length"]>().toEqualTypeOf<2>()
    expectTypeOf(none).returns.toEqualTypeOf<SqlFileQuery<{ one: number }>>()
  })
})
