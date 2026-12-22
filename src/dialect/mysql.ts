import { MYSQL_ERRORS } from "../driver/error-readers.ts"
import { InvalidConfigError } from "../errors.ts"
import { mysqlColumnType } from "../printer/ddl-types.ts"
import { MysqlPrinter } from "../printer/mysql.ts"
import { echo } from "../utils/quote.ts"
import { mariadbCapabilities, MYSQL_CAPABILITIES } from "./capabilities.ts"
import { makeDialect, rejectOptions } from "./make.ts"
import { MARIADB_REFUSED, MYSQL_REFUSED } from "./refused.ts"
import type { Branded, Dialect } from "./types.ts"

export interface MysqlOptions {
  /** `"mariadb"` for a MariaDB server. The default is `"mysql"`. */
  readonly flavor?: "mysql" | "mariadb"
  /** The oldest server you run, as a string: `"8.4"` or `"11.4"`. The default is MySQL 8.4 and MariaDB 10.11. */
  readonly version?: string
}

type MariadbKnown = ["10.11", "11.4", "11.8", "12.3", "13.0", "13.1", "13.2"]
type MajorMinor<S extends string> = S extends `${infer A}.${infer B}.${string}` ? `${A}.${B}` : S
type MariadbBrand<O extends MysqlOptions> = O extends { readonly version: infer V extends string }
  ? MajorMinor<V> extends infer M extends MariadbKnown[number]
    ? Branded<"mysql", "mariadb", M>
    : Branded<"mysql", "mariadb", "10.11">
  : Branded<"mysql", "mariadb", "10.11">

export type MysqlOf<O extends MysqlOptions> = O extends { readonly flavor: "mariadb" }
  ? MariadbBrand<O>
  : "mysql"

/**
 * MySQL / MariaDB dialect factory.
 *
 * Identifier quoting uses backticks (`` `id` ``), parameter placeholders
 * are `?` (positional), and the printer respects MySQL's quirks: no
 * `RETURNING` (MariaDB has it: pass `flavor: "mariadb"`), no `DISTINCT ON`, no
 * `LATERAL`, `INSERT … ON DUPLICATE KEY UPDATE` instead of PG's
 * `ON CONFLICT`, `JSON_EXTRACT` instead of `->>`.
 *
 * ```ts
 * import { defineSchema, serial, sumak, text } from "sumak"
 * import { mysqlDialect } from "sumak/mysql"
 *
 * const schema = defineSchema({
 *   tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
 * })
 *
 * const db = sumak({ dialect: mysqlDialect(), schema })
 * ```
 *
 * Pair with `mysql2` via the `sumak/drivers/mysql2` adapter for
 * end-to-end execution.
 */
export function mysqlDialect<const O extends MysqlOptions = {}>(options?: O): Dialect<MysqlOf<O>> {
  const flavor = options?.flavor
  if (flavor !== undefined && flavor !== "mysql" && flavor !== "mariadb") {
    throw new InvalidConfigError(
      `unknown MySQL flavor ${echo(flavor)}; use "mysql" or "mariadb"`,
      "dialect.flavor",
    )
  }
  rejectOptions("mysql", options, ["flavor", "version"])
  return makeDialect<MysqlOf<O>>("mysql", flavor ?? "mysql", options?.version, {
    refused: flavor === "mariadb" ? MARIADB_REFUSED : MYSQL_REFUSED,
    errors: MYSQL_ERRORS,
    columnType: mysqlColumnType,
    capabilities: flavor === "mariadb" ? mariadbCapabilities : () => MYSQL_CAPABILITIES,
    printer: (dialect) => new MysqlPrinter(dialect),
  })
}
