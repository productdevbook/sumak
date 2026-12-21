import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { compileDDL, ddl } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: { page_rows: { id: integer().notNull(), kind: integer().notNull() } },
})

let pg: PGlite
let lite: any
const drivers: Record<string, () => Driver> = {
  pg: () => pgliteDriver(pg),
  sqlite: () => betterSqlite3Driver(lite),
}

beforeAll(async () => {
  pg = await sharedPglite()
  const Database = (await import("better-sqlite3" as string)).default
  lite = new Database(":memory:")
  const setup = [
    "CREATE TABLE page_rows (id integer NOT NULL, kind integer NOT NULL)",
    "INSERT INTO page_rows (id, kind) VALUES (1, 1), (2, 1), (3, 2), (4, 2), (5, 2)",
  ]
  for (const sql of setup) {
    await pg.exec(sql)
    lite.exec(sql)
  }
})

afterAll(() => lite.close())

describe.each(["pg", "sqlite"])("bound limits on a real %s engine", (dialect) => {
  const open = () =>
    sumak({
      dialect: (dialect === "pg" ? pgDialect() : sqliteDialect()) as ReturnType<typeof pgDialect>,
      driver: drivers[dialect]!(),
      schema,
    })
  const ids = (rows: { id: number }[]) => rows.map((r) => r.id)

  it("limit, offset, both and 0", async () => {
    const rows = open().selectFrom("page_rows").select("id").orderBy("id")
    expect(ids(await rows.limit(2).many())).toEqual([1, 2])
    expect(ids(await rows.limit(2).offset(3).many())).toEqual([4, 5])
    expect(ids(await rows.offset(3).many())).toEqual([4, 5])
    expect(ids(await rows.limit(0).offset(3).many())).toEqual([])
  })

  it("first() and one()", async () => {
    const db = open()
    const rows = db.selectFrom("page_rows").select("id").orderBy("id")
    expect(await rows.first()).toEqual({ id: 1 })
    await expect(rows.one()).rejects.toThrow("found 2 rows")
    expect(await rows.where(({ page_rows: r }) => r.id.eq(4)).one()).toEqual({ id: 4 })
  })

  it("a compiled page size", async () => {
    const page = open()
      .selectFrom("page_rows")
      .select("id")
      .orderBy("id")
      .limit(placeholder("size"))
      .offset(placeholder("from"))
      .toCompiled<{ size: number; from: number }>()
    expect(ids(await page.many({ size: 2, from: 1 }))).toEqual([2, 3])
    expect(ids(await page.many({ size: 1, from: 4 }))).toEqual([5])
  })

  it("a set operation", async () => {
    const db = open()
    const of = (kind: number) =>
      db
        .selectFrom("page_rows")
        .select("id")
        .where(({ page_rows: r }) => r.kind.eq(kind))
    const rows = of(1).union(of(2)).orderBy("id").limit(2).offset(1)
    expect(ids(await rows.many())).toEqual([2, 3])
  })
})

describe("a view with a limit", () => {
  it("is created and read", async () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const top = db.selectFrom("page_rows").select("id").orderBy("id").limit(2).build()
    const { sql, params } = compileDDL(db, ddl(db).createView("top_rows").asSelect(top).build())
    expect(params).toEqual([])
    await pg.exec(sql)
    expect((await pg.query("SELECT id FROM top_rows")).rows).toEqual([{ id: 1 }, { id: 2 }])
  })
})
