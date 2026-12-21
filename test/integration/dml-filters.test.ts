import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { audit, multiTenant, softDelete } from "../../src/index.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { sql } from "../../src/query/sql.ts"
import {
  bigint,
  boolean,
  char,
  integer,
  jsonb,
  serial,
  text,
  timestamptz,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: {
    members: {
      id: integer().primaryKey(),
      email: text().notNull(),
      age: integer(),
      deletedAt: text(),
    },
    bulk: {
      id: serial().primaryKey(),
      name: text().notNull(),
      big: bigint(),
      code: char(3),
      doc: jsonb<{ n: number }>(),
      flag: boolean(),
      at: timestamptz(),
      tenantId: integer(),
      createdAt: timestamptz(),
      updatedAt: timestamptz(),
    },
  },
})

let pg: PGlite
// oxlint-disable-next-line typescript/no-explicit-any
let lite: any
const drivers: Record<string, () => Driver> = {
  pg: () => pgliteDriver(pg),
  sqlite: () => betterSqlite3Driver(lite),
}

const openOn = (dialect: string, plugins: SumakPlugin[] = []) =>
  sumak({
    dialect: (dialect === "pg" ? pgDialect() : sqliteDialect()) as ReturnType<typeof pgDialect>,
    driver: drivers[dialect]!(),
    schema,
    plugins,
  })

beforeAll(async () => {
  pg = await sharedPglite()
  const Database = (await import("better-sqlite3" as string)).default
  lite = new Database(":memory:")
  const setup = [
    'CREATE TABLE members (id integer PRIMARY KEY, email text NOT NULL, age integer, "deletedAt" text)',
    'CREATE UNIQUE INDEX members_live_email ON members (email) WHERE "deletedAt" IS NULL',
  ]
  for (const statement of setup) {
    await pg.exec(statement)
    lite.exec(statement)
  }
  await pg.exec(
    'CREATE TABLE bulk (id serial PRIMARY KEY, name text NOT NULL UNIQUE, big bigint, code char(3), doc jsonb, flag boolean, at timestamptz, "tenantId" integer, "createdAt" timestamptz, "updatedAt" timestamptz)',
  )
}, 60_000)

afterAll(() => lite?.close())

describe.each(["pg", "sqlite"])("filters and counts on a real %s engine", (dialect) => {
  beforeEach(async () => {
    const db = openOn(dialect)
    await db.deleteFrom("members").allRows().exec()
    await db
      .insertInto("members")
      .values([
        { id: 1, email: "a", age: 10, deletedAt: "x" },
        { id: 2, email: "a", age: 20, deletedAt: null },
        { id: 3, email: "b", age: 20, deletedAt: null },
        { id: 4, email: "c", age: null, deletedAt: null },
      ])
      .exec()
  })

  it("whereEq filters by values and by NULL", async () => {
    const db = openOn(dialect)
    const ids = async (values: { age?: number | null; deletedAt?: string | null }) =>
      (await db.selectFrom("members").select("id").whereEq(values).orderBy("id").many()).map(
        (r) => r.id,
      )
    expect(await ids({ age: 20 })).toEqual([2, 3])
    expect(await ids({ age: null })).toEqual([4])
    expect(await ids({ age: 20, deletedAt: "x" })).toEqual([])
    expect(
      (await db.update("members").set({ age: 1 }).whereEq({ age: null }).exec()).affected,
    ).toBe(1)
    expect((await db.deleteFrom("members").whereEq({ id: 1 }).exec()).affected).toBe(1)
  })

  it("the predicate of the target finds the partial index", async () => {
    const db = openOn(dialect)
    const upsert = db
      .insertInto("members")
      .values({ id: 9, email: "a", age: 99 })
      .onConflict(["email"], { where: ({ members }) => members.deletedAt.isNull() })
    await upsert.doUpdate(({ excluded }) => ({ age: excluded.age })).exec()
    const rows = await db
      .selectFrom("members")
      .select("id", "age")
      .whereEq({ email: "a" })
      .orderBy("id")
      .many()
    expect(rows).toEqual([
      { id: 1, age: 10 },
      { id: 2, age: 99 },
    ])
    await upsert.doNothing().exec()
    await expect(
      db
        .insertInto("members")
        .values({ id: 9, email: "a" })
        .onConflict(["email"])
        .doNothing()
        .exec(),
    ).rejects.toThrow()
  })

  it("softDelete leaves the target predicate alone", async () => {
    const db = openOn(dialect, [softDelete({ tables: ["members"], column: "deletedAt" })])
    await db
      .insertInto("members")
      .values({ id: 9, email: "a", age: 99 })
      .onConflict(["email"], { where: ({ members }) => members.deletedAt.isNull() })
      .doUpdate({ age: 7 })
      .exec()
    expect(await db.count("members", ({ members }) => members.age.eq(7))).toBe(1)
  })

  it("counts a table and what a query returns", async () => {
    const db = openOn(dialect)
    expect(await db.count("members")).toBe(4)
    expect(await db.count("members", ({ members }) => members.age.eq(20))).toBe(2)
    const q = db.selectFrom("members").select("email")
    expect(await q.count()).toBe(4)
    expect(await q.distinct().count()).toBe(3)
    expect(await q.groupBy("email").count()).toBe(3)
    expect(await q.orderBy("email").limit(3).offset(2).count()).toBe(2)
    expect(await q.union(db.selectFrom("members").select("email")).count()).toBe(3)
    expect(
      await db
        .with("m", db.selectFrom("members").select("id").whereEq({ age: 20 }))
        .selectFrom("m")
        .select("id")
        .count(),
    ).toBe(2)
    expect(await q.whereEq({ age: 12_345 }).count()).toBe(0)
  })

  it("softDelete leaves deleted rows out of both counts", async () => {
    const db = openOn(dialect, [softDelete({ tables: ["members"], column: "deletedAt" })])
    expect(await db.count("members")).toBe(3)
    expect(await db.selectFrom("members").select("id").count()).toBe(3)
  })
})

describe("an unnest insert on PostgreSQL", () => {
  beforeEach(() => pg.exec("TRUNCATE bulk RESTART IDENTITY"))

  it("writes every type and NULL", async () => {
    const db = openOn("pg")
    const at = new Date("2026-01-02T03:04:05.000Z")
    const rows = await db
      .insertInto("bulk")
      .values(
        [
          {
            name: 'q"uo,te\\{}',
            big: 9007199254740993n,
            code: "abc",
            doc: { n: 1 },
            flag: true,
            at,
          },
          { name: "NULL", big: null, code: null, doc: null, flag: null, at: null },
        ],
        { strategy: "unnest" },
      )
      .returning("id", "name", "big", "code", "doc", "flag", "at")
      .many()
    expect(rows).toEqual([
      {
        id: 1,
        name: 'q"uo,te\\{}',
        big: 9007199254740993n,
        code: "abc",
        doc: { n: 1 },
        flag: true,
        at,
      },
      { id: 2, name: "NULL", big: null, code: null, doc: null, flag: null, at: null },
    ])
  })

  it("refuses a value that is too long instead of cutting it off", async () => {
    await expect(
      openOn("pg")
        .insertInto("bulk")
        .values({ name: "a", code: "abcd" }, { strategy: "unnest" })
        .exec(),
    ).rejects.toMatchObject({
      name: "DbError",
      cause: { message: expect.stringMatching(/too long/) },
    })
  })

  it("inserts 10,000 rows, and updates them on conflict", async () => {
    const db = openOn("pg")
    const rows = Array.from({ length: 10_000 }, (_, i) => ({ name: `n${i}`, big: BigInt(i) }))
    const insert = db.insertInto("bulk").values(rows, { strategy: "unnest" })
    expect((await insert.exec()).affected).toBe(10_000)
    await insert.onConflict(["name"]).doUpdate({ flag: true }).exec()
    expect(await db.count("bulk", ({ bulk }) => bulk.flag.eq(true))).toBe(10_000)
  })

  it("writes the columns of plugins and a shared expression", async () => {
    const db = openOn("pg", [
      multiTenant({ tables: ["bulk"], column: "tenantId", tenantId: 7 }),
      audit({ tables: ["bulk"], createdAt: "createdAt", updatedAt: "updatedAt" }),
    ])
    await db
      .insertInto("bulk")
      .values(
        [
          { name: "a", at: sql<Date>`timestamptz '2026-01-01 00:00:00+00'` },
          { name: "b", at: sql<Date>`timestamptz '2026-01-01 00:00:00+00'` },
        ],
        { strategy: "unnest" },
      )
      .exec()
    const rows = await db
      .selectFrom("bulk")
      .select("name", "tenantId", "at", "createdAt")
      .orderBy("name")
      .many()
    expect(rows.map((r) => [r.name, r.tenantId, r.at])).toEqual([
      ["a", 7, new Date("2026-01-01T00:00:00.000Z")],
      ["b", 7, new Date("2026-01-01T00:00:00.000Z")],
    ])
    expect(rows[0]!.createdAt).toBeInstanceOf(Date)
  })
})
