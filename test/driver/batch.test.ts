import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type {
  BatchOptions,
  BatchStatement,
  Driver,
  DriverCapabilities,
  QueryEvent,
} from "../../src/driver/types.ts"
import {
  DbError,
  InvalidArgumentError,
  InvalidParameterError,
  NestedTransactionOptionsError,
  QueryTimeoutError,
  UnsupportedDialectFeatureError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { multiTenant } from "../../src/index.ts"
import type { SumakConfig } from "../../src/index.ts"
import { bigint, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      score: bigint({ mode: "bigint" }),
      tenant_id: integer(),
    },
  },
})

const INSERT = 'INSERT INTO "users" ("name") VALUES ($1) RETURNING "id"'
const UPDATE = 'UPDATE "users" SET "name" = $1 WHERE ("id" = $2)'

type Config = Partial<Pick<SumakConfig<typeof schema>, "plugins" | "onQuery" | "sqlComments">>

/** A driver whose connection runs the statements itself, or one with `batch()`. */
function setup(
  how: "single" | "batch" | "none",
  config: Config = {},
  failOn?: RegExp,
  over: Partial<DriverCapabilities> = {},
) {
  const log: string[] = []
  const batches: { statements: readonly BatchStatement[]; options: BatchOptions | undefined }[] = []
  const answer = (sql: string) => {
    log.push(sql)
    if (failOn?.test(sql)) throw new Error(`refused: ${sql}`)
  }
  const base: Omit<Driver, "capabilities"> = {
    ...(how === "single" ? { connection: "single" as const } : {}),
    async query(sql) {
      answer(sql)
      return [{ id: 7 }]
    },
    async execute(sql) {
      answer(sql)
      return { affected: 2, insertId: 5 }
    },
  }
  if (how === "batch") {
    base.batch = async (statements, options) => {
      batches.push({ statements, options })
      const at = statements.findIndex((s) => failOn?.test(s.sql))
      if (at >= 0) throw Object.assign(new Error("refused"), { at })
      return statements.map((s) => (s.returnsRows ? [{ id: 7 }] : { affected: 2, insertId: 5 }))
    }
    base.errorInfo = (error) => ({ batchIndex: (error as { at?: number }).at })
  }
  const driver = mockDriver("pg", base, {
    ...(how === "batch" ? { transactions: "batch" } : {}),
    ...over,
  })
  return { db: sumak({ dialect: pgDialect(), schema, driver, ...config }), log, batches }
}

type Db = ReturnType<typeof setup>["db"]
const insert = (db: Db) => db.insertInto("users").values({ name: "a" }).returning("id")
const update = (db: Db, id = 1) =>
  db
    .update("users")
    .set({ name: "b" })
    .where(({ users }) => users.id.eq(id))

describe("db.batch() on a driver without batch()", () => {
  it("runs the statements in one transaction and resolves their results in order", async () => {
    const { db, log } = setup("single")
    const results = await db.batch([insert(db), update(db), db.selectFrom("users").select("id")])
    expect(results).toEqual([[{ id: 7 }], { affected: 2 }, [{ id: 7 }]])
    expect(log).toEqual(["BEGIN", INSERT, UPDATE, 'SELECT "id" FROM "users"', "COMMIT"])
  })

  it("rolls back and names the statement that failed", async () => {
    const { db, log } = setup("single", {}, /^UPDATE/)
    const error = await db.batch([insert(db), update(db), insert(db)]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ batchIndex: 1, sql: UPDATE })
    expect(log).toEqual(["BEGIN", INSERT, UPDATE, "ROLLBACK"])
  })

  it("compiles every statement before it sends the first", async () => {
    const { db, log } = setup("single")
    const bad = update(db, Number.NaN)
    await expect(db.batch([insert(db), bad])).rejects.toBeInstanceOf(InvalidParameterError)
    expect(log).toEqual([])
  })

  it("is one savepoint in a transaction, which goes on after a failure", async () => {
    const { db, log } = setup("single", {}, /^UPDATE/)
    await db.transaction(async (trx) => {
      await expect(trx.batch([insert(trx), update(trx)])).rejects.toMatchObject({ batchIndex: 1 })
      await insert(trx).many()
    })
    expect(log).toEqual([
      "BEGIN",
      'SAVEPOINT "sumak_sp_1"',
      INSERT,
      UPDATE,
      'ROLLBACK TO SAVEPOINT "sumak_sp_1"',
      INSERT,
      "COMMIT",
    ])
  })

  it("passes the options of the transaction on, and refuses them in one", async () => {
    const { db, log } = setup("single")
    await db.batch([update(db)], { isolation: "SERIALIZABLE", readOnly: true, deferrable: true })
    expect(log[0]).toBe("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE")
    await expect(
      db.transaction((trx) => trx.batch([update(trx)], { readOnly: true })),
    ).rejects.toBeInstanceOf(NestedTransactionOptionsError)
  })

  it("takes the run options, also inside a transaction", async () => {
    const events: QueryEvent[] = []
    const { db } = setup("single", { onQuery: (e) => void events.push(e) })
    await db.batch([insert(db), update(db)], { label: "job", timeoutMs: 60_000 })
    expect(events.filter((e) => e.phase === "end").map((e) => [e.operation, e.label])).toEqual([
      ["INSERT", "job"],
      ["UPDATE", "job"],
      ["COMMIT", "job"],
    ])
    const signal = AbortSignal.abort()
    await db.transaction(async (trx) => {
      await trx.batch([update(trx)], { label: "inner", timeoutMs: 60_000 })
      await expect(trx.batch([update(trx)], { signal })).rejects.toMatchObject({
        name: "AbortError",
      })
    })
    expect(events.some((e) => e.label === "inner" && e.operation === "UPDATE")).toBe(true)
  })

  it("keeps the insert id of a plain insert where the dialect has one", async () => {
    const driver = mockDriver("sqlite", {
      connection: "single",
      query: async () => [],
      execute: async () => ({ affected: 1, insertId: 5 }),
    })
    const db = sumak({ dialect: sqliteDialect(), schema, driver })
    const plain = db.insertInto("users").values({ name: "a" })
    expect(await db.batch([plain, plain.orIgnore()])).toEqual([
      { affected: 1, insertId: 5 },
      { affected: 1 },
    ])
  })
})

describe("db.batch() on a driver with batch()", () => {
  it("sends every statement in one call and decodes the rows", async () => {
    const events: QueryEvent[] = []
    const { db, log, batches } = setup("batch", {
      sqlComments: true,
      onQuery: (e) => void events.push(e),
    })
    const results = await db.batch([insert(db).label("add"), update(db)], {
      isolation: "SERIALIZABLE",
    })
    expect(results).toEqual([[{ id: 7 }], { affected: 2 }])
    expect(log).toEqual([])
    expect(batches).toEqual([
      {
        statements: [
          { sql: `/* label=add */ ${INSERT}`, params: ["a"], returnsRows: true },
          { sql: UPDATE, params: ["b", 1], returnsRows: false },
        ],
        options: { isolation: "SERIALIZABLE" },
      },
    ])
    expect(events.map((e) => [e.phase, e.kind, e.operation, e.label])).toEqual([
      ["start", "query", "INSERT", "add"],
      ["start", "execute", "UPDATE", undefined],
      ["end", "query", "INSERT", "add"],
      ["end", "execute", "UPDATE", undefined],
    ])
    expect(new Set(events.map((e) => e.id)).size).toBe(2)
  })

  it("tells the driver what the rows need", async () => {
    const { db, batches } = setup("batch")
    await db.batch([db.selectFrom("users").select("score")])
    expect(batches[0]!.statements[0]!.hints).toEqual({ bigint: true })
  })

  it("reads the failed statement from the client's error", async () => {
    const events: QueryEvent[] = []
    const { db } = setup("batch", { onQuery: (e) => void events.push(e) }, /^UPDATE/)
    const error = await db.batch([insert(db), update(db)]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ batchIndex: 1, sql: UPDATE })
    expect(events.map((e) => e.phase)).toEqual(["start", "start", "error", "error"])
  })

  it("leaves batchIndex out when the client does not say", async () => {
    const { db } = setup("batch")
    const driver = mockDriver(
      "pg",
      {
        query: async () => [],
        execute: async () => ({ affected: 0 }),
        batch: async () => Promise.reject(new Error("no")),
      },
      { transactions: "batch" },
    )
    const other = sumak({ dialect: pgDialect(), schema, driver })
    const error = await other.batch([insert(db), update(db)]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DbError)
    expect((error as DbError).batchIndex).toBeUndefined()
    expect((error as DbError).sql).toBe(`${INSERT};\n${UPDATE}`)
  })

  it("stops waiting when the time is up", async () => {
    const driver = mockDriver(
      "pg",
      {
        query: async () => [],
        execute: async () => ({ affected: 0 }),
        batch: (_statements, options) =>
          new Promise((_, reject) => {
            options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason))
          }),
      },
      { transactions: "batch" },
    )
    const db = sumak({ dialect: pgDialect(), schema, driver })
    await expect(db.batch([update(db as Db)], { timeoutMs: 5 })).rejects.toBeInstanceOf(
      QueryTimeoutError,
    )
  })

  it("does not drop the settings a policy reads", async () => {
    const options = { settings: { "app.tenant_id": 7 } } as BatchOptions
    const only = setup("batch")
    await expect(only.db.batch([update(only.db)], options)).rejects.toBeInstanceOf(
      UnsupportedDriverFeatureError,
    )
    expect(only.batches).toEqual([])

    const log: string[] = []
    const driver = mockDriver(
      "pg",
      {
        connection: "single",
        query: async () => [],
        async execute(sql) {
          log.push(sql)
          return { affected: 1 }
        },
        batch: () => Promise.reject(new Error("sent without the settings")),
      },
      { settings: true },
    )
    const db = sumak({ dialect: pgDialect(), schema, driver })
    await db.batch([update(db)], options)
    expect(log).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", UPDATE, "COMMIT"])
  })

  it("refuses what the dialect or the driver cannot do", async () => {
    const { db, batches } = setup("batch", {}, undefined, { isolation: ["READ COMMITTED"] })
    await expect(db.batch([update(db)], { isolation: "SERIALIZABLE" })).rejects.toBeInstanceOf(
      UnsupportedDriverFeatureError,
    )
    await expect(db.batch([update(db)], { isolation: "SNAPSHOT" })).rejects.toBeInstanceOf(
      UnsupportedDialectFeatureError,
    )
    expect(batches).toEqual([])
  })
})

describe("db.batch()", () => {
  it("sends nothing for an empty array", async () => {
    const { db, log } = setup("single")
    expect(await db.batch([])).toEqual([])
    expect(log).toEqual([])
  })

  it("is refused by a driver with neither batch() nor transactions", async () => {
    const { db, log } = setup("none")
    const error = await db.batch([update(db)]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(error).toMatchObject({
      feature: "batch",
      message: "batches are not supported by this driver",
    })
    expect(log).toEqual([])
  })

  it("takes selects and writes only", async () => {
    const { db } = setup("single")
    for (const item of [null, {}, db.raw`SELECT 1`, update(db).toSQL()]) {
      await expect(db.batch([item as never])).rejects.toBeInstanceOf(InvalidArgumentError)
    }
  })

  it.each(["single", "batch"] as const)("runs the plugins on every item (%s)", async (how) => {
    const { db, log, batches } = setup(how, {
      plugins: [multiTenant({ tables: ["users"], column: "tenant_id", tenantId: 3 })],
    })
    await db.batch([insert(db), update(db), db.selectFrom("users").select("id")])
    const sent = how === "single" ? log.slice(1, -1) : batches[0]!.statements.map((s) => s.sql)
    expect(sent).toEqual([
      'INSERT INTO "users" ("name", "tenant_id") VALUES ($1, $2) RETURNING "id"',
      'UPDATE "users" SET "name" = $1 WHERE (("id" = $2) AND ("tenant_id" = $3))',
      'SELECT "id" FROM "users" WHERE ("tenant_id" = $1)',
    ])
  })
})
