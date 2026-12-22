import { InvalidConfigError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { echo } from "../utils/quote.ts"

export type Engine = "pg" | "mysql" | "mariadb" | "sqlite" | "mssql"

export interface DialectVersion {
  readonly raw: string
  readonly major: number
  readonly minor: number
}

export const ENGINE_NAMES: Readonly<Record<Engine, string>> = {
  pg: "PostgreSQL",
  mysql: "MySQL",
  mariadb: "MariaDB",
  sqlite: "SQLite",
  mssql: "SQL Server",
}

const MSSQL_PRODUCT_YEARS: Readonly<Record<number, number>> = {
  13: 2016,
  14: 2017,
  15: 2019,
  16: 2022,
  17: 2025,
}

function version(raw: string, major: number, minor: number): DialectVersion {
  return Object.freeze({ raw, major, minor })
}

export const MINIMUM_VERSIONS: Readonly<Record<Engine, DialectVersion>> = {
  pg: { raw: "15", major: 15, minor: 0 },
  mysql: { raw: "8.4", major: 8, minor: 4 },
  mariadb: { raw: "10.11", major: 10, minor: 11 },
  sqlite: { raw: "3.45", major: 3, minor: 45 },
  mssql: { raw: "2019", major: 2019, minor: 0 },
}

export function engineOf(name: SQLDialect, flavor?: "mysql" | "mariadb"): Engine {
  return name === "mysql" && flavor === "mariadb" ? "mariadb" : name
}

function reject(engine: Engine, given: unknown, why: string): never {
  throw new InvalidConfigError(
    `${ENGINE_NAMES[engine]} version ${echo(given)} ${why}; the oldest supported is ${MINIMUM_VERSIONS[engine].raw}`,
    "dialect.version",
  )
}

function belowMinimum(engine: Engine, parsed: DialectVersion, given: unknown): void {
  const min = MINIMUM_VERSIONS[engine]
  if (compare(parsed, min.major, min.minor) < 0) {
    reject(engine, given, "is below what sumak supports")
  }
}

function compare(v: DialectVersion, major: number, minor: number): number {
  return v.major !== major ? v.major - major : v.minor - minor
}

export function parseVersion(engine: Engine, given: unknown): DialectVersion {
  if (engine === "pg") {
    if (typeof given !== "number" && typeof given !== "string") {
      reject(engine, given, "must be a number or a string")
    }
    const text = String(given)
    const match = /^(\d+)(?:\.(\d+))?$/.exec(text)
    if (!match) reject(engine, given, "is not a version")
    const parsed = version(text, Number(match[1]), Number(match[2] ?? 0))
    belowMinimum(engine, parsed, given)
    return parsed
  }
  if (engine === "mssql") {
    if (typeof given !== "number" && typeof given !== "string") {
      reject(engine, given, "must be the product year or the product version")
    }
    const text = String(given)
    let year: number | undefined
    if (/^\d{4}$/.test(text)) year = Number(text)
    else {
      const product = /^(\d+)\.\d+(?:\.\d+)*$/.exec(text)
      if (product) year = MSSQL_PRODUCT_YEARS[Number(product[1])]
    }
    if (year === undefined) reject(engine, given, "is not a product year or product version")
    const parsed = version(text, year, 0)
    belowMinimum(engine, parsed, given)
    return parsed
  }
  if (typeof given !== "string") {
    reject(engine, given, 'must be a string such as "' + MINIMUM_VERSIONS[engine].raw + '"')
  }
  const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(given)
  if (!match) reject(engine, given, "is not a version")
  const parsed = version(given, Number(match[1]), Number(match[2]))
  belowMinimum(engine, parsed, given)
  return parsed
}

/**
 * The version a server reports about itself, or undefined when it is none sumak knows. MariaDB can
 * put `5.5.5-` in front of its own.
 */
export function serverVersion(engine: Engine, reported: string): DialectVersion | undefined {
  const match = /^(\d+)(?:\.(\d+))?/.exec(reported.replace(/^5\.5\.5-(?=\d)/, ""))
  if (!match) return undefined
  if (engine !== "mssql") return version(reported, Number(match[1]), Number(match[2] ?? 0))
  const year = MSSQL_PRODUCT_YEARS[Number(match[1])]
  return year === undefined ? undefined : version(reported, year, 0)
}

/** The versions the feature table names, read once. */
const sinceParts = new Map<string, readonly [major: number, minor: number]>()

/** True when `v` is `since` or later; `since` is written like a table entry: "17", "3.53.0", "2022". */
export function versionAtLeast(v: DialectVersion, since: string): boolean {
  let parsed = sinceParts.get(since)
  if (parsed === undefined) {
    const [major = "0", minor = "0"] = since.split(".")
    parsed = [Number(major), Number(minor)]
    sinceParts.set(since, parsed)
  }
  return compare(v, parsed[0], parsed[1]) >= 0
}
