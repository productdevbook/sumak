import { test } from "vitest"

import { sqliteDialect } from "../src/dialect/sqlite.ts"
import { applyResultPlan } from "../src/driver/result-plan.ts"
import type { Row } from "../src/driver/types.ts"
import {
  bigint,
  boolean,
  defineSchema,
  integer,
  jsonb,
  text,
  timestamp,
} from "../src/schema/index.ts"
import { sumak } from "../src/sumak.ts"

/**
 * What turning a driver's rows into the values of the row type costs, for a page of 1,000 rows.
 *
 * Decoding changes the rows in place, so every iteration makes new ones. The first line of each
 * comparison is that alone; the second adds the decoding.
 *
 * Run with:
 *   bunx vitest bench --run bench/decode.bench.ts
 */

const ROWS = 1000

const schema = defineSchema({
  tables: {
    events: {
      id: integer().primaryKey(),
      name: text().notNull(),
      total: bigint().notNull(),
      at: timestamp().notNull(),
      done: boolean().notNull(),
      meta: jsonb().notNull(),
    },
  },
})
const db = sumak({ dialect: sqliteDialect(), schema })
const events = db.selectFrom("events")

/** What a SQLite client hands over: it has no boolean, timestamp or JSON type. */
const STORED = {
  total: "9007199254740993",
  at: "2024-05-06T07:08:09.123Z",
  done: 1,
  meta: '{"a":1,"tags":["x","y"]}',
}

const scenarios = [
  {
    name: "nothing to decode",
    query: events.select("id", "name"),
    row: (id: number): Row => ({ id, name: "a" }),
  },
  {
    name: "bigint",
    query: events.select("id", "total"),
    row: (id: number): Row => ({ id, total: STORED.total }),
  },
  {
    name: "boolean",
    query: events.select("id", "done"),
    row: (id: number): Row => ({ id, done: STORED.done }),
  },
  {
    name: "timestamp",
    query: events.select("id", "at"),
    row: (id: number): Row => ({ id, at: STORED.at }),
  },
  {
    name: "json",
    query: events.select("id", "meta"),
    row: (id: number): Row => ({ id, meta: STORED.meta }),
  },
  {
    name: "four columns",
    query: events.select("total", "at", "done", "meta"),
    row: (): Row => ({ ...STORED }),
  },
]

for (const { name, query, row } of scenarios) {
  const plan = db.resultPlan(query.build())
  const decode = (rows: Row[]): Row[] => (plan === undefined ? rows : applyResultPlan(plan, rows))
  const page = (): Row[] => Array.from({ length: ROWS }, (_, id) => row(id))
  test(`${name}, ${ROWS} rows`, async ({ bench }) => {
    await bench.compare(
      bench("the rows alone", () => {
        page()
      }),
      bench("the rows, decoded", () => {
        decode(page())
      }),
    )
  })
}
