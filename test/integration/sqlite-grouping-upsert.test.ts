import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { column } from "../../src/query/expression.ts"
import { cube, groupingSets, rollup } from "../../src/query/functions.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void; exec(sql: string): void }

let raw: BetterSqlite3Database & { close(): void; exec(sql: string): void }

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec(`
    CREATE TABLE sgu_stage (id INTEGER PRIMARY KEY, a TEXT NOT NULL);
    CREATE TABLE sgu_target (id INTEGER PRIMARY KEY, a TEXT NOT NULL);
    INSERT INTO sgu_stage VALUES (1, 'x'), (2, 'y');
    INSERT INTO sgu_target VALUES (1, 'old');
  `)
})

afterEach(() => {
  raw.close()
})

const schema = defineSchema({
  tables: {
    sgu_stage: { id: integer().primaryKey(), a: text().notNull() },
    sgu_target: { id: integer().primaryKey(), a: text().notNull() },
  },
})

describe("sqlite grouping and INSERT … SELECT … ON CONFLICT against better-sqlite3", () => {
  it("GROUP BY ROLLUP(a) is rejected by SQLite", () => {
    expect(() => raw.prepare('SELECT a FROM sgu_stage GROUP BY ROLLUP("a")')).toThrow(
      /syntax|no such function/i,
    )
  })

  it("sumak refuses ROLLUP, CUBE and GROUPING SETS on sqlite", () => {
    const db = sumak({ dialect: liveSqliteDialect(), schema })
    const grouped = (build: () => ReturnType<typeof rollup>) =>
      db
        .selectFrom("sgu_stage")
        .select("a")
        .groupBy(() => build())
        .toSQL()
    expect(() => grouped(() => rollup(column("a")))).toThrow(UnsupportedDialectFeatureError)
    expect(() => grouped(() => cube(column("a")))).toThrow(UnsupportedDialectFeatureError)
    expect(() => grouped(() => groupingSets([[column("a")]]))).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("INSERT … SELECT … ON CONFLICT DO NOTHING executes", async () => {
    const db = sumak({
      dialect: liveSqliteDialect(),
      driver: betterSqlite3Driver(raw),
      schema,
    })
    const query = db
      .insertInto("sgu_target")
      .fromSelect(["id", "a"], db.selectFrom("sgu_stage").select("id", "a"))
      .onConflict(["id"])
      .doNothing()
    expect(query.toSQL().sql).toBe(
      'INSERT INTO "sgu_target" ("id", "a") SELECT "id", "a" FROM "sgu_stage" WHERE true ON CONFLICT ("id") DO NOTHING',
    )
    await query.exec()
    const rows = raw.prepare("SELECT id, a FROM sgu_target ORDER BY id").all()
    expect(rows).toEqual([
      { id: 1, a: "old" },
      { id: 2, a: "y" },
    ])
  })

  it("the same statement without WHERE true is not what SQLite accepts as an upsert", () => {
    expect(() =>
      raw
        .prepare(
          'INSERT INTO "sgu_target" ("id", "a") SELECT "id", "a" FROM "sgu_stage" ON CONFLICT ("id") DO NOTHING',
        )
        .run(),
    ).toThrow()
  })
})
