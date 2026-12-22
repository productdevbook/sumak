import { InvalidConfigError, UnsupportedDriverFeatureError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import type { Driver, IsolationLevel } from "./types.ts"

const ADAPTERS: Record<SQLDialect, readonly [factory: string, entry: string]> = {
  pg: ["pgDriver", "pg"],
  mysql: ["mysql2Driver", "mysql2"],
  sqlite: ["betterSqlite3Driver", "better-sqlite3"],
  mssql: ["mssqlDriver", "mssql"],
}

const nameOf = (driver: Driver): string => driver.name ?? "this driver"

/**
 * Throws when `driver` cannot serve `dialect`, or declares what its methods contradict. `option`
 * is where the driver was given.
 */
export function assertDriver(driver: Driver, dialect: SQLDialect, option = "driver"): void {
  const refuse = (message: string): never => {
    throw new InvalidConfigError(
      option === "driver" ? message : `${option}: ${message}`,
      `${option}.capabilities`,
    )
  }
  const { capabilities } = driver as Partial<Driver>
  if (capabilities === undefined) {
    return refuse("this driver declares no capabilities; see the 0.8 section of MIGRATION.md")
  }
  const name = nameOf(driver)
  if (capabilities.dialect !== dialect) {
    const [factory, entry] = ADAPTERS[dialect]
    return refuse(
      driver.name === undefined
        ? `this driver is for ${capabilities.dialect} but the dialect is ${dialect}`
        : `${name} used with ${dialect}Dialect(); import ${factory} from "sumak/drivers/${entry}"`,
    )
  }
  const { stream, copy, transactions } = capabilities
  if (stream !== false && !driver.stream) {
    refuse(`${name} declares stream: "${stream}" but has no stream()`)
  }
  if (stream === false && driver.stream) refuse(`${name} declares stream: false but has stream()`)
  if (copy && !driver.copy) refuse(`${name} declares copy: true but has no copy()`)
  if (transactions === "batch" && !driver.batch) {
    refuse(`${name} declares transactions: "batch" but has no batch()`)
  }
  if (transactions === "interactive" && !driver.transaction && driver.connection !== "single") {
    refuse(
      `${name} declares transactions: "interactive" but may run statements on several connections; implement Driver.transaction() or declare connection: "single"`,
    )
  }
}

const checks = new WeakMap<Driver, () => void>()

/** Runs `check` before `driver` is said to lack a feature: a closed connection lacks them all. */
export function checkFirst(driver: Driver, check: () => void): void {
  checks.set(driver, check)
}

function refuse(driver: Driver, feature: string, what: string, hint = ""): never {
  checks.get(driver)?.()
  throw new UnsupportedDriverFeatureError({
    driver: driver.name,
    feature,
    message: `${what} not supported by ${nameOf(driver)}${hint}`,
  })
}

export function assertInteractive(driver: Driver, isolation: IsolationLevel | undefined): void {
  const { transactions } = driver.capabilities
  if (transactions !== "interactive") {
    const hint = transactions === "batch" ? "; use db.batch()" : ""
    refuse(driver, "transactions", "transactions are", hint)
  }
  assertIsolation(driver, isolation)
}

export function assertIsolation(driver: Driver, isolation: IsolationLevel | undefined): void {
  if (isolation !== undefined && !driver.capabilities.isolation.includes(isolation)) {
    refuse(driver, "isolation", `isolation level "${isolation}" is`)
  }
}

/** Throws when `driver` has no way to run several statements as one. */
export function assertBatches(driver: Driver): void {
  if (!driver.batch && driver.capabilities.transactions !== "interactive") {
    refuse(driver, "batch", "batches are")
  }
}

export function assertSettings(driver: Driver): void {
  if (!driver.capabilities.settings) refuse(driver, "settings", "session settings are")
}

export function assertSavepoints(driver: Driver): void {
  if (!driver.capabilities.savepoints) refuse(driver, "savepoints", "savepoints are")
}

export function assertStreams(
  driver: Driver,
): asserts driver is Driver & Required<Pick<Driver, "stream">> {
  if (driver.capabilities.stream === false || !driver.stream) {
    refuse(driver, "stream", "streaming is")
  }
}

export function assertListens(
  driver: Driver,
): asserts driver is Driver & Required<Pick<Driver, "listen">> {
  if (!driver.capabilities.listen || !driver.listen) refuse(driver, "listen", "listen() is")
}

export function assertTimeouts(driver: Driver): void {
  if (driver.capabilities.cancel === "none") {
    refuse(driver, "timeoutMs", "statement timeouts are")
  }
}
