import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { escapeLike } from "../../src/index.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: { like_rows: { id: serial().primaryKey(), fullName: text() } },
})
const names = ["50%_off", "50xyoff", "a\\b", "[x]y"]

type Sqlite = {
  exec(sql: string): void
  prepare(sql: string): { run(...p: unknown[]): unknown; all(...p: unknown[]): unknown[] }
  close(): void
}

let pg: PGlite
let lite: Sqlite

beforeAll(async () => {
  pg = await sharedPglite()
  await pg.exec("CREATE TABLE like_rows (id SERIAL PRIMARY KEY, full_name TEXT)")
  for (const n of names) await pg.query("INSERT INTO like_rows (full_name) VALUES ($1)", [n])
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Sqlite
  lite = new Database(":memory:")
  lite.exec("CREATE TABLE like_rows (id INTEGER PRIMARY KEY, full_name TEXT)")
  for (const n of names) lite.prepare("INSERT INTO like_rows (full_name) VALUES (?)").run(n)
})

afterAll(async () => {
  await pg.exec("DROP TABLE like_rows")
  lite.close()
})

const query = (db: any, text: string, escape: string) =>
  db
    .selectFrom("like_rows")
    .select("fullName")
    .where(({ like_rows }: any) =>
      like_rows.fullName.like(`${escapeLike(text, escape)}%`, { escape }),
    )
    .toSQL()

describe("contains, startsWith and endsWith on a real engine", () => {
  const cases: ["contains" | "startsWith" | "endsWith", string, string[]][] = [
    ["contains", "%_", ["50%_off"]],
    ["contains", "\\", ["a\\b"]],
    ["contains", "[x]", ["[x]y"]],
    ["startsWith", "50%", ["50%_off"]],
    ["startsWith", "_", []],
    ["endsWith", "off", ["50%_off", "50xyoff"]],
    ["endsWith", "_off", ["50%_off"]],
  ]
  const match = (db: any, method: string, text: string) =>
    db
      .selectFrom("like_rows")
      .select("fullName")
      .where(({ like_rows }: any) => like_rows.fullName[method](text))
      .orderBy("id")
      .toSQL()

  it.each(cases)("%s(%j)", async (method, text, expected) => {
    const onPg = match(sumak({ dialect: pgDialect(), schema }), method, text)
    const { rows } = await pg.query<{ fullName: string }>(onPg.sql, onPg.params)
    expect(rows.map((r) => r.fullName)).toEqual(expected)
    const onLite = match(sumak({ dialect: liveSqliteDialect(), schema }), method, text)
    const lites = lite.prepare(onLite.sql).all(...onLite.params) as { fullName: string }[]
    expect(lites.map((r) => r.fullName)).toEqual(expected)
  })
})

describe("like with an escape on a real engine", () => {
  const cases: [string, string, string[]][] = [
    ["\\", "50%_", ["50%_off"]],
    ["!", "50%_", ["50%_off"]],
    ["\\", "a\\b", ["a\\b"]],
    ["!", "[x]", ["[x]y"]],
  ]

  it.each(cases)("PGlite, escape %j, text %j", async (escape, text, expected) => {
    const q = query(sumak({ dialect: pgDialect(), schema }), text, escape)
    const { rows } = await pg.query<{ fullName: string }>(q.sql, q.params)
    expect(rows.map((r) => r.fullName)).toEqual(expected)
  })

  it.each(cases)("better-sqlite3, escape %j, text %j", (escape, text, expected) => {
    const q = query(sumak({ dialect: liveSqliteDialect(), schema }), text, escape)
    const rows = lite.prepare(q.sql).all(...q.params) as { fullName: string }[]
    expect(rows.map((r) => r.fullName)).toEqual(expected)
  })
})
