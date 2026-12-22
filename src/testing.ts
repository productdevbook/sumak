// sumak/testing: databases for your tests, and the checks a driver has to pass.
import type { Dialect } from "./dialect/types.ts"
import type { Driver, DriverCapabilities } from "./driver/types.ts"
import { within } from "./testing/assert.ts"
import { ANSWER_MS, assertAnswers, contractCases } from "./testing/cases.ts"
import type { CaseContext, ContractCase } from "./testing/cases.ts"
import { countCalls } from "./testing/counting.ts"
import { createTables, dropTables, openDatabase } from "./testing/database.ts"

export { testDb, testTransaction } from "./testing/test-db.ts"
export type { TestTransaction } from "./testing/test-db.ts"

/**
 * The driver {@link driverContract} checks. The database of `make()` must be one the cases can
 * write to; on SQL Server it needs `ALLOW_SNAPSHOT_ISOLATION`.
 *
 * ```ts
 * import Database from "better-sqlite3"
 * import { betterSqlite3Driver } from "sumak/drivers/better-sqlite3"
 * import { sqliteDialect } from "sumak/sqlite"
 * import type { DriverContractTarget } from "sumak/testing"
 *
 * const target: DriverContractTarget = {
 *   dialect: sqliteDialect(),
 *   capabilities: {
 *     dialect: "sqlite",
 *     transactions: "interactive",
 *     savepoints: true,
 *     isolation: [],
 *     stream: "exclusive",
 *     cancel: "none",
 *     namedStatements: false,
 *     settings: false,
 *     copy: false,
 *   },
 *   async make() {
 *     const db = new Database(":memory:")
 *     return {
 *       driver: betterSqlite3Driver(db),
 *       async dispose() {
 *         db.close()
 *       },
 *     }
 *   },
 * }
 * ```
 *
 * @experimental
 */
export interface DriverContractTarget {
  /** The dialect of the database, with its version where the default is newer than the server. */
  readonly dialect: Dialect
  /**
   * What the driver should declare. It decides the names of the cases, and the driver's own
   * `capabilities` must be equal to it.
   */
  readonly capabilities: DriverCapabilities
  /** The most connections the driver opens; the cases ask for twice as many at once. Default: 10 */
  readonly connections?: number
  /** Opens a new driver; each case calls it once, and `dispose()` when it is done. */
  make(): Promise<{ readonly driver: Driver; dispose(): Promise<void> }>
}

/**
 * One check of {@link driverContract}: `run()` rejects when the driver does not pass it.
 *
 * ```ts
 * import type { DriverContractCase } from "sumak/testing"
 *
 * export async function report(cases: readonly DriverContractCase[]): Promise<void> {
 *   for (const { name, run } of cases) {
 *     await run()
 *     console.log(`${name} passed`)
 *   }
 * }
 * ```
 *
 * @experimental
 */
export interface DriverContractCase {
  /** `"tx.commit"`, or `"tx.commit.refused"` for a driver whose capabilities rule the case out. */
  readonly name: string
  run(): Promise<void>
}

/**
 * The checks every driver of sumak passes, for any test runner: values come back unchanged,
 * transactions are atomic, a signal and a time limit work, streams give their connection back. The
 * list has the same length for every driver. A case the capabilities rule out is replaced by
 * `<name>.refused`, which checks that sumak refuses the call and that nothing reached the driver.
 *
 * Run the cases one after the other: each creates the tables `sumak_conf_*` and drops them.
 *
 * ```ts
 * import test from "node:test"
 * import { Pool } from "pg"
 * import { pgDriver } from "sumak/drivers/pg"
 * import { pgDialect } from "sumak/pg"
 * import { driverContract } from "sumak/testing"
 *
 * const cases = driverContract({
 *   dialect: pgDialect(),
 *   capabilities: pgDriver(new Pool()).capabilities,
 *   async make() {
 *     const pool = new Pool({ connectionString: "postgres://localhost/contract" })
 *     return { driver: pgDriver(pool), dispose: () => pool.end() }
 *   },
 * })
 * for (const { name, run } of cases) test(name, run)
 * ```
 *
 * @experimental
 */
export function driverContract(target: DriverContractTarget): readonly DriverContractCase[] {
  return contractCases(target.dialect, target.capabilities).map((given) => ({
    name: given.name,
    run: () => runCase(target, given),
  }))
}

async function runCase(target: DriverContractTarget, given: ContractCase): Promise<void> {
  const { dialect, connections = 10 } = target
  const { driver, dispose } = await target.make()
  try {
    const counted = countCalls(driver)
    const db = openDatabase(dialect, counted.driver)
    const context: CaseContext = {
      dialect,
      driver: counted.driver,
      declared: target.capabilities,
      db,
      connections,
      calls: counted.calls,
    }
    if (!given.tables) return await given.run(context)
    await dropTables(db)
    await createTables(db)
    let passed = false
    try {
      await given.run(context)
      await assertAnswers(db, connections * 2)
      passed = true
    } finally {
      const dropped = within(ANSWER_MS, dropTables(db), "dropping the tables")
      await dropped.catch((error: unknown) => {
        if (passed) throw error
      })
    }
  } finally {
    await dispose()
  }
}
