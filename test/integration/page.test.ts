import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import {
  bigserial,
  boolean,
  date,
  doublePrecision,
  numeric,
  real,
  text,
  time,
  timestamp,
  timestamptz,
  uuid,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const mood = namedEnum("mood", ["happy", "sad"])

const schema = defineSchema({
  enums: [mood],
  tables: {
    events: {
      id: bigserial().primaryKey(),
      at: timestamp().notNull(),
      zoned: timestamptz().notNull(),
      day: date().notNull(),
      hour: time().notNull(),
      amount: numeric(30, 10).notNull(),
      ratio: doublePrecision().notNull(),
      small: real().notNull(),
      ok: boolean().notNull(),
      name: text().notNull(),
      token: uuid().notNull(),
      mood: mood.column().notNull(),
    },
  },
})

async function open() {
  const pg = await sharedPglite()
  const db = sumak({ dialect: pgDialect(), schema, driver: pgliteDriver(pg) })
  await applyMigration(db, {}, schema)
  // Values a JavaScript Date or number would round.
  await pg.exec(`
    INSERT INTO events (at, zoned, day, hour, amount, ratio, small, ok, name, token, mood)
    SELECT '2024-01-01 00:00:00.123450'::timestamp + (i / 2) * interval '1 microsecond',
           '2024-01-01 00:00:00.123450+02'::timestamptz + (i / 2) * interval '1 microsecond',
           '2024-01-01'::date + i / 3,
           '10:00:00.000001'::time + (i / 2) * interval '1 microsecond',
           12345678901234567890.0000000001 + (i / 2) * 0.0000000001,
           0.1 + (i / 2) * 1e-16, 0.1 * i, i % 2 = 0, 'n' || i % 3,
           ('00000000-0000-4000-8000-00000000000' || i % 4)::uuid,
           (ARRAY['happy', 'sad'])[1 + i % 2]::mood
    FROM generate_series(1, 7) i`)
  return { db, pg }
}

describe("page() on PostgreSQL", () => {
  it("returns two timestamps that differ in microseconds once each", async () => {
    const { db, pg } = await open()
    await pg.exec(`DELETE FROM events WHERE id NOT IN (1, 2)`)
    const q = db
      .selectFrom("events")
      .select("id", "at")
      .cursor(({ events }) => [events.at, events.id], { limit: 1 })
    const first = await q.page()
    const second = await q.page({ after: first.endCursor })
    expect(first.rows[0]!.at).toEqual(second.rows[0]!.at)
    expect([...first.rows, ...second.rows].map((r) => r.id)).toEqual([1n, 2n])
    expect(second.hasNext).toBe(false)
    expect((await q.page({ before: second.startCursor })).rows).toEqual(first.rows)
  })

  it("walks every type of key in the order the database has, both ways", async () => {
    const { db } = await open()
    const columns = [
      "at",
      "zoned",
      "day",
      "hour",
      "amount",
      "ratio",
      "small",
      "ok",
      "name",
      "token",
      "mood",
    ] as const
    for (const column of columns) {
      for (const direction of ["asc", "desc"] as const) {
        const base = db.selectFrom("events").select("id")
        const all = await base
          .orderBy(({ events }) => [events[column][direction](), events.id])
          .many()
        const q = base.cursor(({ events }) => [events[column][direction](), events.id], {
          limit: 2,
        })
        const ahead: bigint[] = []
        const back: bigint[] = []
        let page = await q.page({ secret: "s" })
        for (;;) {
          ahead.push(...page.rows.map((r) => r.id))
          if (!page.hasNext || ahead.length > 20) break
          page = await q.page({ after: page.endCursor, secret: "s" })
        }
        for (;;) {
          back.unshift(...page.rows.map((r) => r.id))
          if (!page.hasPrev || back.length > 20) break
          page = await q.page({ before: page.startCursor, secret: "s" })
        }
        const expected = all.map((r) => r.id)
        expect(ahead, `${column} ${direction}`).toEqual(expected)
        expect(back, `${column} ${direction} back`).toEqual(expected)
      }
    }
  })

  it("paginate() counts what the query returns", async () => {
    const { db } = await open()
    const base = db.selectFrom("events").select("name").orderBy("name")
    for (const q of [base, base.distinct(), base.distinctOn("name")]) {
      const all = await q.many()
      const { rows, total } = await q.paginate({ page: 1, pageSize: 2 })
      expect(total).toBe(all.length)
      expect(rows).toEqual(all.slice(0, 2))
    }
  })
})
