import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { generateDDL } from "../../../src/builder/ddl/db.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { pgDriver } from "../../../src/drivers/pg.ts"
import { diffSchemas } from "../../../src/migrate/diff.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { bigint, integer, serial, text, timestamp } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import {
  cidr,
  citext,
  daterange,
  inet,
  int4range,
  macaddr,
  tsrange,
  tsvector,
  vector,
} from "../../../src/schema/pg-types.ts"
import { sumak } from "../../../src/sumak.ts"
import { livePgDialect } from "../../helpers/live-server.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    pgt_rows: {
      id: serial().primaryKey(),
      tagList: text().notNull().array(),
      scoreGrid: integer().array(2),
      bigIds: bigint().array(),
      localAt: timestamp().array(),
      homeAddr: inet(),
      homeNet: cidr(),
      nicMac: macaddr(),
      searchDoc: tsvector(),
      loginName: citext(),
      altNames: citext().array(),
      intSpan: int4range(),
      tsSpan: tsrange(),
      daySpan: daterange(),
      embedding: vector(3),
      embeddings: vector(2).array(),
    },
  },
})

let pool: any
let driver: Driver

beforeAll(async () => {
  if (!enabled) return
  const pg = (await import("pg" as string)) as { Pool: new (cfg: unknown) => any }
  pool = new pg.Pool({
    host: "127.0.0.1",
    port: Number(env?.LIVE_PG_PORT ?? 5433),
    user: "postgres",
    password: "sumak",
    database: "postgres",
    max: 1,
  })
  driver = pgDriver(pool)
  await pool.query("DROP TABLE IF EXISTS pgt_rows")
  await pool.query("CREATE EXTENSION IF NOT EXISTS vector")
  await pool.query("CREATE EXTENSION IF NOT EXISTS citext")
  for (const q of generateDDL(sumak({ dialect: livePgDialect(), schema }))) await pool.query(q.sql)
})

afterAll(async () => {
  if (!enabled) return
  await pool.query("DROP TABLE IF EXISTS pgt_rows")
  await pool.end()
})

const db = () => sumak({ dialect: livePgDialect(), driver, schema })

describe.skipIf(!enabled)("PostgreSQL types on node-postgres and pgvector", () => {
  it("each type decodes to its documented JavaScript type", async () => {
    const written = {
      tagList: ["a", "b c", 'q"x'],
      scoreGrid: [
        [1, 2],
        [3, 4],
      ],
      bigIds: [1n, 9007199254740993n],
      localAt: [new Date("2024-01-02T03:04:05.000Z")],
      homeAddr: "192.168.0.1/24",
      homeNet: "10.0.0.0/8",
      nicMac: "08:00:2b:01:02:03",
      searchDoc: "'a' 'b'",
      loginName: "AbC",
      altNames: ["Xy", "zW"],
      intSpan: "[1,5)",
      tsSpan: '["2024-01-01 00:00:00","2024-02-01 00:00:00")',
      daySpan: "[2024-01-01,2024-02-01)",
      embedding: [1, 2.5, -3],
      embeddings: [
        [1, 2],
        [3, 4],
      ],
    }
    const row = await db().insertInto("pgt_rows").values(written).returningAll().one()
    expect(row).toEqual({ id: expect.any(Number), ...written })
  })

  it("a vector of the wrong length is refused before the database", async () => {
    await expect(
      db()
        .insertInto("pgt_rows")
        .values({ tagList: [], embedding: [1, 2] })
        .exec(),
    ).rejects.toThrow("takes an array of 3 finite numbers")
  })

  it("a vector is a parameter of a comparison", async () => {
    await expect(
      db()
        .selectFrom("pgt_rows")
        .select("embedding")
        .where(({ pgt_rows }) => pgt_rows.embedding.eq([1, 2.5, -3]))
        .one(),
    ).resolves.toEqual({ embedding: [1, 2.5, -3] })
  })

  it("vector(3) to vector(2) is one ALTER against the live column", async () => {
    const smaller = defineSchema({
      casing: "snake_case",
      tables: { pgt_rows: { id: serial().primaryKey(), embedding: vector(2) } },
    })
    const live = await readLiveSchema(db(), smaller)
    expect(diffSchemas(live.before, smaller, { allowDestructive: "ignore" })).toHaveLength(1)
  })
})
