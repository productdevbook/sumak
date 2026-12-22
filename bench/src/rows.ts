import { gt, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import {
  bigint as dBigint,
  boolean as dBoolean,
  integer as dInteger,
  jsonb as dJsonb,
  pgTable,
  text as dText,
  timestamp as dTimestamp,
} from "drizzle-orm/pg-core"
import { Kysely, PostgresDialect } from "kysely"
import pg from "pg"

import { pgDriver } from "../../src/drivers/pg.ts"
import {
  bigint,
  boolean,
  defineSchema,
  integer,
  jsonb,
  placeholder,
  sumak,
  text,
  timestamptz,
} from "../../src/index.ts"
import { pgDialect } from "../../src/pg.ts"
import { FakePgPool } from "./fake-pg.ts"
import type { Field, PgTypes } from "./fake-pg.ts"

export interface EventRow {
  readonly id: number
  readonly name: string
  readonly total: bigint
  readonly active: boolean
  readonly createdAt: Date
  readonly meta: { readonly tags: readonly string[]; readonly score: number }
}

type Call = () => PromiseLike<readonly EventRow[]>

/** One statement against a `pg.Pool` that answers with `rows` rows, from the call to the decoded rows. */
export interface RowsScenario {
  readonly name: string
  readonly rows: number
  readonly sumak: () => Call
  readonly kysely: () => Call
  readonly drizzle: () => Call
}

const field = (name: string, dataTypeID: number): Field => ({ name, dataTypeID, format: "text" })
const FIELDS = [
  field("id", 23),
  field("name", 25),
  field("total", 20),
  field("active", 16),
  field("createdAt", 1184),
  field("meta", 3802),
]

const FIRST_TOTAL = 9_007_199_254_740_993n
const FIRST_TIME = Date.UTC(2024, 4, 6, 7, 8, 9, 123)

export function expectedRows(count: number): EventRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    name: `event-${i}`,
    total: FIRST_TOTAL + BigInt(i),
    active: i % 2 === 0,
    createdAt: new Date(FIRST_TIME + i * 1000),
    meta: { tags: ["x", "y"], score: i },
  }))
}

function pool(count: number, types?: PgTypes): FakePgPool {
  const rows = expectedRows(count).map((row) => [
    String(row.id),
    row.name,
    String(row.total),
    row.active ? "t" : "f",
    row.createdAt.toISOString().replace("T", " ").replace("Z", "+00"),
    JSON.stringify(row.meta),
  ])
  return new FakePgPool({ fields: FIELDS, rows, ...(types === undefined ? {} : { types }) })
}

const schema = defineSchema({
  tables: {
    events: {
      id: integer().primaryKey(),
      name: text().notNull(),
      total: bigint().notNull(),
      active: boolean().notNull(),
      createdAt: timestamptz().notNull(),
      meta: jsonb<EventRow["meta"]>().notNull(),
    },
  },
})

const events = pgTable("events", {
  id: dInteger("id").primaryKey(),
  name: dText("name").notNull(),
  total: dBigint("total", { mode: "bigint" }).notNull(),
  active: dBoolean("active").notNull(),
  createdAt: dTimestamp("createdAt", { withTimezone: true }).notNull(),
  meta: dJsonb("meta").$type<EventRow["meta"]>().notNull(),
})

/** kysely decodes nothing: a `bigint` comes from the parsers its users give to `pg.Pool`. */
const KYSELY_TYPES: PgTypes = {
  getTypeParser: (oid, format) =>
    oid === 20 ? BigInt : (pg.types as unknown as PgTypes).getTypeParser(oid, format),
}

const COLUMNS = ["id", "name", "total", "active", "createdAt", "meta"] as const

const sumakDb = (count: number) =>
  sumak({ dialect: pgDialect(), driver: pgDriver(pool(count) as never), schema })

const kyselyDb = (count: number) =>
  new Kysely<{ events: EventRow }>({
    dialect: new PostgresDialect({ pool: pool(count, KYSELY_TYPES) as never }),
  })

const live = (rows: number): RowsScenario => ({
  name: `run-${rows}`,
  rows,
  sumak: () => {
    const db = sumakDb(rows)
    return () =>
      db
        .selectFrom("events")
        .select(...COLUMNS)
        .where(({ events }) => events.id.gt(0))
        .many()
  },
  kysely: () => {
    const db = kyselyDb(rows)
    return () => db.selectFrom("events").select(COLUMNS).where("id", ">", 0).execute()
  },
  drizzle: () => {
    const db = drizzle({ client: pool(rows) as never })
    return () => db.select().from(events).where(gt(events.id, 0))
  },
})

const prepared = (rows: number): RowsScenario => ({
  name: `run-prepared-${rows}`,
  rows,
  sumak: () => {
    const query = sumakDb(rows)
      .selectFrom("events")
      .select(...COLUMNS)
      .where(({ events }) => events.id.gt(placeholder("id")))
      .toCompiled<{ id: number }>()
    return () => query.many({ id: 0 })
  },
  kysely: () => {
    const db = kyselyDb(rows)
    const compiled = db.selectFrom("events").select(COLUMNS).where("id", ">", 0).compile()
    return async () => (await db.executeQuery<EventRow>({ ...compiled, parameters: [0] })).rows
  },
  drizzle: () => {
    // With `jit` drizzle generates the function that maps a row, once per prepared query.
    const query = drizzle({ client: pool(rows) as never, jit: true })
      .select()
      .from(events)
      .where(gt(events.id, sql.placeholder("id")))
      .prepare("events")
    return () => query.execute({ id: 0 })
  },
})

const PAGES = [1, 100, 1000]

export const rowsScenarios: RowsScenario[] = [...PAGES.map(live), ...PAGES.map(prepared)]
