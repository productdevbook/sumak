import { MysqlPrinter } from "../printer/mysql.ts"
import type { Dialect } from "./types.ts"

/**
 * MySQL / MariaDB dialect factory.
 *
 * Identifier quoting uses backticks (`` `id` ``), parameter placeholders
 * are `?` (positional), and the printer respects MySQL's quirks: no
 * `RETURNING` (MariaDB has it, MySQL doesn't; sumak refuses the feature
 * to keep the cross-target story honest), no `DISTINCT ON`, no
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
export function mysqlDialect(): Dialect<"mysql"> {
  return {
    name: "mysql",
    transactionalDdl: false,
    createPrinter() {
      return new MysqlPrinter()
    },
  }
}
