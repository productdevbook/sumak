import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { SumakError } from "../../src/errors.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"

const dialects: Record<SQLDialect, () => Dialect> = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  mssql: mssqlDialect,
  sqlite: sqliteDialect,
}

/** Each call, transaction and pin takes the next connection of a two-connection pool. */
function twoConnectionPool(failOn?: RegExp) {
  const log: { conn: number; sql: string }[] = []
  let next = 0
  const checkout = (): number => (next++ % 2) + 1
  const on = (conn: () => number): Driver => {
    const run = (sql: string): void => {
      log.push({ conn: conn(), sql })
      if (failOn?.test(sql)) throw new Error("boom")
    }
    return {
      async query(sql) {
        run(sql)
        return []
      },
      async execute(sql) {
        run(sql)
        return { affected: 0 }
      },
    }
  }
  const driver: Driver = {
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
  }
  return { driver, log }
}

async function migrate(
  dialect: keyof typeof dialects,
  options: MigrationOptions = {},
  failOn?: RegExp,
) {
  const { driver, log } = twoConnectionPool(failOn)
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

const MSSQL = (proc: string, owner: string) =>
  `BEGIN EXEC ${proc} @Resource = 'sumak-migrate', ${proc === "sp_getapplock" ? "@LockMode = 'Exclusive', " : ""}@LockOwner = '${owner}' END`

describe("the migration lock is held on the connection that migrates", () => {
  it("pg: an advisory xact lock right after BEGIN, no unlock", async () => {
    expect(await migrate("pg")).toEqual({
      connections: [1],
      sql: [
        "BEGIN",
        "SELECT pg_advisory_xact_lock(hashtext('sumak-migrate'))",
        "CREATE TABLE",
        "CREATE TABLE",
        "COMMIT",
      ],
    })
  })

  it("pg, transaction: false: a session lock around the steps, search_path reset before release", async () => {
    expect(await migrate("pg", { transaction: false, searchPath: "app" })).toEqual({
      connections: [1],
      sql: [
        "SELECT pg_advisory_lock(hashtext('sumak-migrate'))",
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
        "SELECT GET_LOCK('sumak-migrate', -1)",
        "CREATE TABLE",
        "CREATE TABLE",
        "SELECT RELEASE_LOCK('sumak-migrate')",
      ],
    })
  })

  it("mssql: a lock owned by the transaction", async () => {
    expect(await migrate("mssql")).toEqual({
      connections: [1],
      sql: [
        "BEGIN",
        MSSQL("sp_getapplock", "Transaction"),
        "CREATE TABLE",
        "CREATE TABLE",
        "COMMIT",
      ],
    })
  })

  it("mssql, transaction: false: a session lock on one connection", async () => {
    expect(await migrate("mssql", { transaction: false })).toEqual({
      connections: [1],
      sql: [
        MSSQL("sp_getapplock", "Session"),
        "CREATE TABLE",
        "CREATE TABLE",
        MSSQL("sp_releaseapplock", "Session"),
      ],
    })
  })

  it("sqlite: the transaction is the lock, so transaction: false needs lock: false", async () => {
    expect((await migrate("sqlite")).sql).toEqual([
      "BEGIN",
      "CREATE TABLE",
      "CREATE TABLE",
      "COMMIT",
    ])
    for (const options of [{ transaction: false }, { transaction: false, lock: true }]) {
      await expect(migrate("sqlite", options)).rejects.toThrow("Pass --no-lock / lock: false")
    }
    expect((await migrate("sqlite", { transaction: false, lock: false })).sql).toEqual([
      "CREATE TABLE",
      "CREATE TABLE",
    ])
  })

  it("says what a driver that cannot pin needs, before sending anything", async () => {
    const { driver, log } = twoConnectionPool()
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
