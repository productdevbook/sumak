import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"
import { sharedPglite } from "./shared-pglite.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void }

const schema = defineSchema({
  tables: {
    set_a: { id: integer().notNull() },
    set_b: { id: integer().notNull() },
    set_c: { id: integer().notNull() },
  },
})

const SEED = `
  CREATE TABLE set_a (id integer NOT NULL);
  CREATE TABLE set_b (id integer NOT NULL);
  CREATE TABLE set_c (id integer NOT NULL);
  INSERT INTO set_a VALUES (1), (2), (3);
  INSERT INTO set_b VALUES (2), (3), (4);
  INSERT INTO set_c VALUES (3), (4), (5);
`

let pg: PGlite
let lite: BetterSqlite3Database & { close(): void }

beforeAll(async () => {
  pg = await sharedPglite()
  await pg.exec(SEED)
  lite = new Database(":memory:")
  lite.exec(SEED)
})

afterAll(async () => {
  await pg.exec("DROP TABLE set_a, set_b, set_c")
  lite.close()
})

type Rows = { id: number }[]

async function runBoth(
  build: (db: ReturnType<typeof pgDb>) => { toSQL(): { sql: string; params: readonly unknown[] } },
  buildLite: (db: ReturnType<typeof liteDb>) => {
    toSQL(): { sql: string; params: readonly unknown[] }
  },
): Promise<{ pg: number[]; sqlite: number[] }> {
  const p = build(pgDb()).toSQL()
  const s = buildLite(liteDb()).toSQL()
  const pgRows = (await pg.query<{ id: number }>(p.sql, [...p.params])).rows
  const liteRows = lite.prepare(s.sql).all(...s.params) as unknown as Rows
  const ids = (rows: Rows) => rows.map((r) => r.id).sort((a, b) => a - b)
  return { pg: ids(pgRows), sqlite: ids(liteRows) }
}

function pgDb() {
  return sumak({ dialect: pgDialect(), schema })
}

function liteDb() {
  return sumak({ dialect: liveSqliteDialect(), schema })
}

describe("set operation grouping on a live engine", () => {
  it("(a UNION b) INTERSECT c differs from a UNION (b INTERSECT c)", async () => {
    const left = await runBoth(
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .union(db.selectFrom("set_b").select("id"))
          .intersect(db.selectFrom("set_c").select("id")),
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .union(db.selectFrom("set_b").select("id"))
          .intersect(db.selectFrom("set_c").select("id")),
    )
    expect(left).toEqual({ pg: [3, 4], sqlite: [3, 4] })

    const right = await runBoth(
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .union(
            db.selectFrom("set_b").select("id").intersect(db.selectFrom("set_c").select("id")),
          ),
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .union(
            db.selectFrom("set_b").select("id").intersect(db.selectFrom("set_c").select("id")),
          ),
    )
    expect(right).toEqual({ pg: [1, 2, 3, 4], sqlite: [1, 2, 3, 4] })
  })

  it("a EXCEPT (b UNION c) differs from (a EXCEPT b) UNION c", async () => {
    const grouped = await runBoth(
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .except(db.selectFrom("set_b").select("id").union(db.selectFrom("set_c").select("id"))),
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .except(db.selectFrom("set_b").select("id").union(db.selectFrom("set_c").select("id"))),
    )
    expect(grouped).toEqual({ pg: [1], sqlite: [1] })

    const chained = await runBoth(
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .except(db.selectFrom("set_b").select("id"))
          .union(db.selectFrom("set_c").select("id")),
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .except(db.selectFrom("set_b").select("id"))
          .union(db.selectFrom("set_c").select("id")),
    )
    expect(chained).toEqual({ pg: [1, 3, 4, 5], sqlite: [1, 3, 4, 5] })
  })

  it("a paginated operand keeps its own LIMIT", async () => {
    const rows = await runBoth(
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .union(db.selectFrom("set_c").select("id").orderBy("id", "DESC").limit(1)),
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .union(db.selectFrom("set_c").select("id").orderBy("id", "DESC").limit(1)),
    )
    expect(rows).toEqual({ pg: [1, 2, 3, 5], sqlite: [1, 2, 3, 5] })
  })

  it("an operand with its own WITH runs", async () => {
    const rows = await runBoth(
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .union(db.with("x", db.selectFrom("set_b").select("id")).selectFrom("x").select("id")),
      (db) =>
        db
          .selectFrom("set_a")
          .select("id")
          .union(db.with("x", db.selectFrom("set_b").select("id")).selectFrom("x").select("id")),
    )
    expect(rows).toEqual({ pg: [1, 2, 3, 4], sqlite: [1, 2, 3, 4] })
  })
})
