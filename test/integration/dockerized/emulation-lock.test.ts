import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

const schema = defineSchema({
  tables: { sel_job: { id: integer().primaryKey(), state: varchar(10).notNull() } },
})

const LOCK_TIMEOUT = 1222

let pool: any
let db: ReturnType<typeof open>

function open(types: any) {
  return sumak({ dialect: mssqlDialect(), driver: mssqlDriver(pool, { types }), schema })
}

type Db = Pick<typeof db, "selectFrom" | "update" | "insertInto">

const claim = (on: Db) =>
  on
    .selectFrom("sel_job")
    .select("id")
    .where(({ sel_job }) => sel_job.state.eq("ready"))
    .orderBy("id")
    .limit(1)
    .lock({ mode: "update", skipLocked: true })
    .first()

const byId = (on: Db, id: number) =>
  on
    .selectFrom("sel_job")
    .select("id")
    .where(({ sel_job }) => sel_job.id.eq(id))

/** Resolves to the SQL Server error number, or to `undefined` when the statement ran. */
const errorNumber = async (run: Promise<unknown>): Promise<number | undefined> => {
  try {
    await run
    return undefined
  } catch (error) {
    for (let e = error as any; e; e = e.cause) if (typeof e.number === "number") return e.number
    throw error
  }
}

beforeAll(async () => {
  if (!enabled) return
  const module = (await import("mssql" as string)) as any
  const types = module.default ?? module
  pool = new types.ConnectionPool({
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    database: "master",
    requestTimeout: 10_000,
    options: { trustServerCertificate: true, encrypt: false },
  })
  await pool.connect()
  db = open(types)
})

beforeEach(async () => {
  if (!enabled) return
  await pool.request().query("DROP TABLE IF EXISTS sel_job")
  await pool
    .request()
    .query("CREATE TABLE sel_job (id INT NOT NULL PRIMARY KEY, state VARCHAR(10) NOT NULL)")
  await pool
    .request()
    .query("INSERT INTO sel_job (id, state) VALUES (1, 'ready'), (2, 'ready'), (3, 'ready')")
})

afterAll(async () => {
  if (!enabled) return
  await pool.request().query("DROP TABLE IF EXISTS sel_job")
  await pool.close()
})

describe.skipIf(!enabled)("row locks on SQL Server, two sessions", () => {
  it("skipLocked gives the second session the next row", async () => {
    await db.transaction(async (first) => {
      expect(await claim(first)).toEqual({ id: 1 })
      await db.transaction(async (second) => {
        expect(await claim(second)).toEqual({ id: 2 })
      })
    })
  })

  it("noWait fails at once on a locked row, and works on another", async () => {
    await db.transaction(async (first) => {
      await byId(first, 1).lock({ mode: "update" }).one()
      const second = (id: number) =>
        db.transaction((trx) => byId(trx, id).lock({ mode: "update", noWait: true }).many())
      expect(await errorNumber(second(1))).toBe(LOCK_TIMEOUT)
      expect(await second(2)).toEqual([{ id: 2 }])
    })
  })

  it("a plain read of a row locked for update is not blocked", async () => {
    await db.transaction(async (first) => {
      await byId(first, 1).lock({ mode: "update" }).one()
      expect(await byId(db, 1).one()).toEqual({ id: 1 })
    })
  })

  it("share allows a second share and an insert, and blocks an update", async () => {
    await db.transaction(async (first) => {
      await byId(first, 1).lock({ mode: "share" }).one()
      const shared = db.transaction((trx) =>
        byId(trx, 1).lock({ mode: "share", noWait: true }).many(),
      )
      expect(await shared).toEqual([{ id: 1 }])
      await db.insertInto("sel_job").values({ id: 4, state: "new" }).exec()

      const update = db.transaction(async (trx) => {
        await trx.raw`SET LOCK_TIMEOUT 200`.exec()
        await trx
          .update("sel_job")
          .set({ state: "done" })
          .where(({ sel_job }) => sel_job.id.eq(1))
          .exec()
      })
      expect(await errorNumber(update)).toBe(LOCK_TIMEOUT)
    })
  })
})
