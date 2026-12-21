import type { Driver, DriverCapabilities } from "../../src/driver/types.ts"
import type { SQLDialect } from "../../src/types.ts"

export function mockCapabilities(
  dialect: SQLDialect,
  over: Partial<DriverCapabilities> = {},
): DriverCapabilities {
  return {
    dialect,
    transactions: "interactive",
    savepoints: true,
    isolation: [
      "READ UNCOMMITTED",
      "READ COMMITTED",
      "REPEATABLE READ",
      "SERIALIZABLE",
      "SNAPSHOT",
    ],
    stream: false,
    cancel: "local",
    namedStatements: false,
    settings: false,
    copy: false,
    ...over,
  }
}

/** Gives `driver` the capabilities its methods stand for, also for methods it gets later. */
export function mockDriver<T extends Omit<Driver, "capabilities">>(
  dialect: SQLDialect,
  driver: T,
  over: Partial<DriverCapabilities> = {},
): NoInfer<T> & Pick<Driver, "capabilities"> {
  return Object.defineProperty(driver, "capabilities", {
    enumerable: true,
    configurable: true,
    get: () =>
      mockCapabilities(dialect, {
        transactions: driver.transaction || driver.connection === "single" ? "interactive" : "none",
        stream: driver.stream ? "interleaved" : false,
        copy: driver.copy !== undefined,
        ...over,
      }),
  }) as T & Pick<Driver, "capabilities">
}
