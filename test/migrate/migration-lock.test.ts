import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { InvalidConfigError, SumakError } from "../../src/errors.ts"
import { MigrationLockTimeoutError } from "../../src/migrate/lock.ts"
import type { MigrationLock } from "../../src/migrate/lock.ts"
import {
  applyMigration,
  MigrationStepError,
  runPlan,
  withMigrationLock,
} from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"

const dialects: Record<SQLDialect, () => Dialect> = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  mssql: mssqlDialect,
  sqlite: sqliteDialect,
}

/** What a server with a free lock and a session timeout of 7 answers. */
function healthy(sql: string): unknown {
  if (sql.includes("GET_LOCK")) return 1
  if (sql.includes("pg_try_advisory")) return true
  return sql.includes("sp_getapplock") ? 0 : 7
}

/** Each call, transaction and pin takes the next connection of a two-connection pool. */
function twoConnectionPool(
  dialect: SQLDialect,
  failOn?: RegExp,
  answer: (sql: string) => unknown = healthy,
) {
  const log: { conn: number; sql: string }[] = []
  let next = 0
  const checkout = (): number => (next++ % 2) + 1
  const on = (conn: () => number): Driver => {
    const run = (sql: string): void => {
      log.push({ conn: conn(), sql })
      if (failOn?.test(sql)) throw new Error("boom")
    }
    return mockDriver(dialect, {
      async query(sql) {
        run(sql)
        return [{ code: answer(sql) }]
      },
      async execute(sql) {
        run(sql)
        return { affected: 0 }
      },
    })
  }
  const driver: Driver = mockDriver(dialect, {
    ...on(checkout),
    async transaction(fn) {
      const id = checkout()
      log.push({ conn: id, sql: "BEGIN" })
      const result = await fn(on(() => id))
      log.push({ conn: id, sql: "COMMIT" })
      return result
    },
    async pin(fn) {
      const id = checkout()
      return fn(on(() => id))
    },
  })
  return { driver, log }
}

async function migrate(
  dialect: keyof typeof dialects,
  options: MigrationOptions = {},
  failOn?: RegExp,
) {
  const { driver, log } = twoConnectionPool(dialect, failOn)
  const db = sumak({ dialect: dialects[dialect](), driver, schema: defineSchema({ tables: {} }) })
  await applyMigration(db, {}, { ml_a: { id: integer() }, ml_b: { id: integer() } }, options).catch(
    (e: Error) => {
      if (!failOn) throw e
    },
  )
  return {
    connections: [...new Set(log.map((l) => l.conn))],
    sql: log.map((l) => (l.sql.startsWith("CREATE TABLE") ? "CREATE TABLE" : l.sql)),
  }
}

const PG_XACT_LOCK = "SELECT pg_try_advisory_xact_lock(hashtext('sumak-migrate')) AS locked"
const PG_LOCK = "SELECT pg_try_advisory_lock(hashtext('sumak-migrate')) AS locked"
const PG_UNLOCK = "SELECT pg_advisory_unlock(hashtext('sumak-migrate'))"

const GET_APP_LOCK = (owner: string, timeout = 10000) =>
  `DECLARE @r int; EXEC @r = sp_getapplock @Resource = 'sumak-migrate', @LockMode = 'Exclusive', @LockOwner = '${owner}', @LockTimeout = ${timeout}; SELECT @r AS code`

describe("the migration lock is held on the connection that migrates", () => {
  it("pg: an advisory xact lock right after BEGIN, no unlock", async () => {
    expect(await migrate("pg")).toEqual({
      connections: [1],
      sql: ["BEGIN", PG_XACT_LOCK, "CREATE TABLE", "CREATE TABLE", "COMMIT"],
    })
  })

  it("pg, transaction: false: a session lock around the steps, search_path reset before release", async () => {
    expect(await migrate("pg", { transaction: false, searchPath: "app" })).toEqual({
      connections: [1],
      sql: [
        PG_LOCK,
        'SET search_path TO "app"',
        "CREATE TABLE",
        "CREATE TABLE",
        "RESET search_path",
        "SELECT pg_advisory_unlock(hashtext('sumak-migrate'))",
      ],
    })
  })

  it("pg, transaction: false, lock: false: search_path still stays on one connection", async () => {
    const options = { transaction: false, lock: false, searchPath: "app" }
    expect(await migrate("pg", options)).toEqual({
      connections: [1],
      sql: ['SET search_path TO "app"', "CREATE TABLE", "CREATE TABLE", "RESET search_path"],
    })
  })

  it("resets and unlocks when a step fails", async () => {
    const options = { transaction: false, searchPath: "app" }
    expect((await migrate("pg", options, /^CREATE TABLE/)).sql.slice(-2)).toEqual([
      "RESET search_path",
      "SELECT pg_advisory_unlock(hashtext('sumak-migrate'))",
    ])
  })

  it("mysql: GET_LOCK, the steps and RELEASE_LOCK on one connection, no transaction", async () => {
    expect(await migrate("mysql")).toEqual({
      connections: [1],
      sql: [
        "SELECT GET_LOCK('sumak-migrate', 30) AS code",
        "CREATE TABLE",
        "CREATE TABLE",
        "SELECT RELEASE_LOCK('sumak-migrate')",
      ],
    })
  })

  it("mssql: a lock owned by the transaction", async () => {
    expect(await migrate("mssql")).toEqual({
      connections: [1],
      sql: ["BEGIN", GET_APP_LOCK("Transaction"), "CREATE TABLE", "CREATE TABLE", "COMMIT"],
    })
  })

  it("mssql, transaction: false: a session lock on one connection", async () => {
    expect(await migrate("mssql", { transaction: false })).toEqual({
      connections: [1],
      sql: [
        GET_APP_LOCK("Session"),
        "CREATE TABLE",
        "CREATE TABLE",
        "BEGIN EXEC sp_releaseapplock @Resource = 'sumak-migrate', @LockOwner = 'Session' END",
      ],
    })
  })

  it("sqlite: the transaction is the lock, so transaction: false needs lock: false", async () => {
    expect(await migrate("sqlite")).toEqual({
      connections: [1],
      sql: ["BEGIN", "CREATE TABLE", "CREATE TABLE", "COMMIT"],
    })
    for (const options of [{ transaction: false }, { transaction: false, lock: true }]) {
      await expect(migrate("sqlite", options)).rejects.toThrow("Pass --no-lock / lock: false")
    }
    expect((await migrate("sqlite", { transaction: false, lock: false })).sql).toEqual([
      "CREATE TABLE",
      "CREATE TABLE",
    ])
  })

  it("says what a driver that cannot pin needs, before sending anything", async () => {
    const { driver, log } = twoConnectionPool("mysql")
    const { pin: _pin, ...unpinnable } = driver
    const db = sumak({
      dialect: mysqlDialect(),
      driver: unpinnable,
      schema: defineSchema({ tables: {} }),
    })
    const error = await applyMigration(db, {}, { ml_a: { id: integer() } }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SumakError)
    expect((error as Error).message).toContain("the driver cannot pin one")
    expect(log).toEqual([])
  })
})

describe("a lock that is not taken stops the migration", () => {
  const attempt = async (
    dialect: "pg" | "mysql" | "mssql",
    answers: unknown[],
    options: MigrationOptions = {},
  ) => {
    const { driver, log } = twoConnectionPool(dialect, undefined, () => answers.shift())
    const db = sumak({ dialect: dialects[dialect](), driver, schema: defineSchema({ tables: {} }) })
    const error = await applyMigration(db, {}, { ml_a: { id: integer() } }, options).catch(
      (e: unknown) => e as MigrationLockTimeoutError,
    )
    return { error, sql: log.map((l) => l.sql) }
  }

  it.each([
    ["pg", null, "pg_try_advisory_xact_lock returned null"],
    ["mysql", 0, undefined],
    ["mysql", null, "GET_LOCK returned null"],
    ["mssql", -999, "sp_getapplock returned -999"],
  ] as const)("%s answers %s", async (dialect, answer, cause) => {
    const { error, sql } = await attempt(dialect, [answer])
    expect(error).toBeInstanceOf(MigrationLockTimeoutError)
    expect(error).toMatchObject({
      code: "SUMAK_MIGRATE_LOCK_TIMEOUT",
      key: "sumak-migrate",
      timeoutMs: 30000,
      message: 'could not take the migration lock "sumak-migrate" within 30000 ms',
    })
    expect((error as { cause?: Error }).cause?.message).toBe(cause)
    expect(sql.some((s) => /CREATE|RELEASE|COMMIT/.test(s))).toBe(false)
  })

  it("mssql waits in requests shorter than the client's own request timeout", async () => {
    const waits = [10000, 10000, 10000].map((ms) => GET_APP_LOCK("Transaction", ms))
    const { error, sql } = await attempt("mssql", [-1, -1, -1])
    expect(error).toBeInstanceOf(MigrationLockTimeoutError)
    expect((error as { cause?: Error }).cause).toBeUndefined()
    expect(sql).toEqual(["BEGIN", ...waits])

    const second = await attempt("mssql", [-1, 1])
    expect(second.sql.at(-1)).toBe("COMMIT")
  })
})

describe("lockTimeoutMs", () => {
  const waiting = async (
    dialect: SQLDialect,
    options: MigrationOptions,
    answers: unknown[],
  ): Promise<{ error: unknown; sql: string[] }> => {
    const { driver, log } = twoConnectionPool(dialect, undefined, () => answers.shift() ?? false)
    const db = sumak({ dialect: dialects[dialect](), driver, schema: defineSchema({ tables: {} }) })
    let error: unknown
    await applyMigration(db, {}, { ml_a: { id: integer() } }, options).catch((e: unknown) => {
      error = e
    })
    return { error, sql: log.map((l) => l.sql.split(" (")[0]!) }
  }

  it("pg asks again until the lock is free, in both modes", async () => {
    const tx = await waiting("pg", {}, [false, false, true])
    expect(tx.error).toBeUndefined()
    expect(tx.sql).toEqual([
      "BEGIN",
      PG_XACT_LOCK,
      PG_XACT_LOCK,
      PG_XACT_LOCK,
      'CREATE TABLE "ml_a"',
      "COMMIT",
    ])
    const session = await waiting("pg", { transaction: false }, [false, true])
    expect(session.sql).toEqual([PG_LOCK, PG_LOCK, 'CREATE TABLE "ml_a"', PG_UNLOCK])
  })

  it("pg gives up at the timeout and runs nothing", async () => {
    const { error, sql } = await waiting("pg", { lockTimeoutMs: 150 }, [])
    expect(error).toBeInstanceOf(MigrationLockTimeoutError)
    expect((error as Error).message).toBe(
      'could not take the migration lock "sumak-migrate" within 150 ms',
    )
    expect(sql.length).toBeGreaterThan(2)
    expect([...new Set(sql)]).toEqual(["BEGIN", PG_XACT_LOCK])
  })

  it("0 asks once", async () => {
    expect((await waiting("pg", { lockTimeoutMs: 0 }, [])).sql).toEqual(["BEGIN", PG_XACT_LOCK])
    expect((await waiting("mysql", { lockTimeoutMs: 0 }, [0])).sql).toEqual([
      "SELECT GET_LOCK('sumak-migrate', 0) AS code",
    ])
    expect((await waiting("mssql", { lockTimeoutMs: 0 }, [-1])).sql.at(-1)).toContain(
      "@LockTimeout = 0;",
    )
  })

  it("mysql rounds up to whole seconds, mssql takes the rest in the last request", async () => {
    expect((await waiting("mysql", { lockTimeoutMs: 1001 }, [0])).sql).toEqual([
      "SELECT GET_LOCK('sumak-migrate', 2) AS code",
    ])
    const { sql } = await waiting("mssql", { lockTimeoutMs: 12_500 }, [-1, -1])
    expect(sql.map((s) => /@LockTimeout = (\d+)/.exec(s)?.[1])).toEqual([
      undefined,
      "10000",
      "2500",
    ])
  })

  it("sqlite waits 30 s by default where sumak sends BEGIN itself", async () => {
    const { driver, log } = twoConnectionPool("sqlite")
    const db = sumak({
      dialect: sqliteDialect(),
      driver: mockDriver("sqlite", {
        connection: "single",
        query: driver.query,
        execute: driver.execute,
      }),
      schema: defineSchema({ tables: {} }),
    })
    await applyMigration(db, {}, { ml_a: { id: integer() } })
    expect(log.map((l) => l.sql.split(" (")[0])).toEqual([
      "PRAGMA busy_timeout",
      "PRAGMA busy_timeout = 30000",
      "BEGIN IMMEDIATE",
      "PRAGMA busy_timeout = 7",
      'CREATE TABLE "ml_a"',
      "COMMIT",
      "PRAGMA busy_timeout = 7",
    ])
  })

  it("sqlite under withMigrationLock still begins through the driver's own transaction()", async () => {
    const { driver, log } = twoConnectionPool("sqlite")
    const db = sumak({
      dialect: sqliteDialect(),
      driver,
      schema: defineSchema({ tables: {} }),
    })
    await withMigrationLock(db, (on, left) =>
      applyMigration(on, {}, { ml_a: { id: integer() } }, left),
    )
    expect(log.map((l) => l.sql.split(" (")[0])).toEqual(["BEGIN", 'CREATE TABLE "ml_a"', "COMMIT"])
  })

  it("sqlite leaves a driver that cannot pin its own busy timeout, unless one is asked for", async () => {
    const { driver, log } = twoConnectionPool("sqlite")
    const { pin: _pin, ...unpinnable } = driver
    const db = sumak({
      dialect: sqliteDialect(),
      driver: unpinnable,
      schema: defineSchema({ tables: {} }),
    })
    const tables = { ml_a: { id: integer() } }
    await applyMigration(db, {}, tables)
    expect(log.map((l) => l.sql.split(" (")[0])).toEqual(["BEGIN", 'CREATE TABLE "ml_a"', "COMMIT"])
    await expect(applyMigration(db, {}, tables, { lockTimeoutMs: 10 })).rejects.toThrow(
      "the driver cannot pin one",
    )
  })
})

describe("ddlLockTimeoutMs", () => {
  it("pg sets it for the transaction, after the migration lock", async () => {
    expect((await migrate("pg", { ddlLockTimeoutMs: 5000 })).sql).toEqual([
      "BEGIN",
      PG_XACT_LOCK,
      "SELECT current_setting('lock_timeout') AS value",
      "SET LOCAL lock_timeout = '5000ms'",
      "CREATE TABLE",
      "CREATE TABLE",
      "SET LOCAL lock_timeout = '7'",
      "COMMIT",
    ])
  })

  it("pg without a transaction sets it for the session and puts it back, also after a failure", async () => {
    const options = { transaction: false, ddlLockTimeoutMs: 5000 }
    const set = [
      PG_LOCK,
      "SELECT current_setting('lock_timeout') AS value",
      "SET lock_timeout = '5000ms'",
      "CREATE TABLE",
    ]
    const reset = ["SET lock_timeout = '7'", PG_UNLOCK]
    expect(await migrate("pg", options)).toEqual({
      connections: [1],
      sql: [...set, "CREATE TABLE", ...reset],
    })
    expect((await migrate("pg", options, /^CREATE TABLE/)).sql).toEqual([...set, ...reset])
  })

  it("mysql takes whole seconds", async () => {
    expect(await migrate("mysql", { ddlLockTimeoutMs: 1500 })).toEqual({
      connections: [1],
      sql: [
        "SELECT GET_LOCK('sumak-migrate', 30) AS code",
        "SELECT @@SESSION.lock_wait_timeout AS value",
        "SET SESSION lock_wait_timeout = 2",
        "CREATE TABLE",
        "CREATE TABLE",
        "SET SESSION lock_wait_timeout = 7",
        "SELECT RELEASE_LOCK('sumak-migrate')",
      ],
    })
  })

  it("mssql sets it outside the transaction, so a rollback cannot skip putting it back", async () => {
    const run = await migrate("mssql", { ddlLockTimeoutMs: 1500 }, /^CREATE TABLE/)
    expect(run).toEqual({
      connections: [1],
      sql: [
        "SELECT @@LOCK_TIMEOUT AS value",
        "SET LOCK_TIMEOUT 1500",
        "BEGIN TRANSACTION",
        GET_APP_LOCK("Transaction"),
        "CREATE TABLE",
        "ROLLBACK TRANSACTION",
        "SET LOCK_TIMEOUT 7",
      ],
    })
  })

  it("sqlite, with and without the lock", async () => {
    expect((await migrate("sqlite", { ddlLockTimeoutMs: 1500 })).sql).toEqual([
      "PRAGMA busy_timeout",
      "PRAGMA busy_timeout = 30000",
      "BEGIN IMMEDIATE",
      "PRAGMA busy_timeout = 1500",
      "CREATE TABLE",
      "CREATE TABLE",
      "COMMIT",
      "PRAGMA busy_timeout = 7",
    ])
    const unlocked = { ddlLockTimeoutMs: 1500, lock: false, transaction: false } as const
    expect((await migrate("sqlite", unlocked)).sql).toEqual([
      "PRAGMA busy_timeout",
      "PRAGMA busy_timeout = 1500",
      "CREATE TABLE",
      "CREATE TABLE",
      "PRAGMA busy_timeout = 7",
    ])
  })

  it("is lifted for a CONCURRENTLY statement", async () => {
    const { driver, log } = twoConnectionPool("pg")
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    const nodes = [
      ddl(db).createTable("ml_a").addColumn("id", "integer").build(),
      ddl(db).reindex("TABLE", "ml_a").concurrently().build(),
      ddl(db).dropTable("ml_a").build(),
    ]
    const steps = nodes.map((node) => compileDDL(db, node))
    await runPlan(
      db,
      { nodes, steps, modes: nodes.map(() => "shared"), hasDestructiveSteps: true },
      { transaction: false, lock: false, ddlLockTimeoutMs: 5000 },
    )
    expect(log.map((l) => l.sql).slice(1)).toEqual([
      "SET lock_timeout = '5000ms'",
      steps[0]!.sql,
      "SET lock_timeout = '7'",
      'REINDEX TABLE CONCURRENTLY "ml_a"',
      "SET lock_timeout = '5000ms'",
      steps[2]!.sql,
      "SET lock_timeout = '7'",
    ])
  })
})

describe("a lock of your own", () => {
  const custom = (fail?: "acquire" | "release"): MigrationLock => ({
    async acquire(conn) {
      if (fail === "acquire") throw new Error("not mine")
      await conn.execute("TAKE", [])
    },
    async release(conn) {
      await conn.execute("GIVE", [])
      if (fail === "release") throw new Error("lost it")
    },
  })
  const run = async (
    dialect: SQLDialect,
    options: MigrationOptions = {},
    fail?: "acquire" | "release",
    failOn?: RegExp,
  ) => {
    const { driver, log } = twoConnectionPool(dialect, failOn)
    const db = sumak({ dialect: dialects[dialect](), driver, schema: defineSchema({ tables: {} }) })
    const error = await applyMigration(
      db,
      {},
      { ml_a: { id: integer() } },
      { ...options, lock: custom(fail) },
    ).then(
      () => undefined,
      (e: unknown) => e as Error,
    )
    return {
      error,
      connections: [...new Set(log.map((l) => l.conn))],
      sql: log.map((l) => (l.sql.startsWith("CREATE TABLE") ? "CREATE TABLE" : l.sql)),
    }
  }

  it.each([
    ["pg", "BEGIN", "COMMIT"],
    ["sqlite", "BEGIN IMMEDIATE", "COMMIT"],
    ["mssql", "BEGIN TRANSACTION", "COMMIT TRANSACTION"],
  ] as const)(
    "%s: taken once around the transaction, on its connection",
    async (dialect, begin, commit) => {
      expect(await run(dialect)).toEqual({
        error: undefined,
        connections: [1],
        sql: ["TAKE", begin, "CREATE TABLE", commit, "GIVE"],
      })
    },
  )

  it("works without a transaction, on sqlite too", async () => {
    for (const dialect of ["mysql", "sqlite"] as const) {
      expect((await run(dialect, { transaction: false })).sql).toEqual([
        "TAKE",
        "CREATE TABLE",
        "GIVE",
      ])
    }
  })

  it("is released after a failure, and the failure is what the caller sees", async () => {
    const { error, sql } = await run("pg", {}, "release", /^CREATE TABLE/)
    expect(sql).toEqual(["TAKE", "BEGIN", "CREATE TABLE", "ROLLBACK", "GIVE"])
    expect(error).toBeInstanceOf(MigrationStepError)
  })

  it("an acquire that rejects stops the run and is not released", async () => {
    const { error, sql } = await run("pg", {}, "acquire")
    expect(error?.message).toBe("not mine")
    expect(sql).toEqual([])
  })

  it("a release that rejects is reported", async () => {
    expect((await run("pg", {}, "release")).error?.message).toBe("lost it")
  })
})

describe("run options that cannot be honoured throw before anything is sent", () => {
  it.each([
    [{ lock: "table" }, 'lock takes "advisory", false or { acquire, release }'],
    [{ lock: { acquire() {} } }, 'lock takes "advisory", false or { acquire, release }'],
    [{ lock: false, lockTimeoutMs: 10 }, "lockTimeoutMs limits the wait"],
    [{ lock: { acquire() {}, release() {} }, lockTimeoutMs: 10 }, "lockTimeoutMs limits the wait"],
    [{ lockTimeoutMs: -1 }, "lockTimeoutMs takes a whole number of milliseconds from 0"],
    [{ lockTimeoutMs: Number.NaN }, "got NaN"],
    [{ lockTimeoutMs: 2 ** 31 }, "to 2147483647, got 2147483648"],
    [{ ddlLockTimeoutMs: 0 }, "ddlLockTimeoutMs takes a whole number of milliseconds from 1"],
    [{ ddlLockTimeoutMs: 1.5 }, "got 1.5"],
  ])("%o", async (options, message) => {
    const { driver, log } = twoConnectionPool("pg")
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    const error = await applyMigration(
      db,
      {},
      { ml_a: { id: integer() } },
      options as MigrationOptions,
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidConfigError)
    expect((error as Error).message).toContain(message)
    expect(log).toEqual([])
  })

  it('"advisory" and true are the default', async () => {
    const usual = await migrate("pg")
    expect(await migrate("pg", { lock: "advisory" })).toEqual(usual)
    expect(await migrate("pg", { lock: true })).toEqual(usual)
  })
})
