import type { Driver } from "../../src/driver/types.ts"
import type { PgliteDatabase } from "../../src/drivers/pglite.ts"
import { pgliteDriver } from "../../src/drivers/pglite.ts"

export { pgliteDriver }

/**
 * `pgliteDriver` without `transaction()`: sumak then sends BEGIN, COMMIT and ROLLBACK through
 * `execute`, so a test that wraps the driver sees or changes every statement of a transaction.
 */
export function pgliteStatements(pg: PgliteDatabase): Driver {
  const { transaction: _, ...driver } = pgliteDriver(pg)
  return driver
}

/** `pgliteDriver` with a stream of buffered rows, for tests of `.stream()` itself. */
export function pgliteStreams(pg: PgliteDatabase): Driver {
  const driver = pgliteDriver(pg)
  return {
    ...driver,
    capabilities: { ...driver.capabilities, stream: "interleaved" },
    async *stream(sql, params, options) {
      yield* await driver.query(sql, params, options)
    },
  }
}
