import { MSSQL_ERRORS } from "../driver/error-readers.ts"
import { mssqlColumnType } from "../printer/ddl-types.ts"
import { MssqlPrinter } from "../printer/mssql.ts"
import { MSSQL_CAPABILITIES } from "./capabilities.ts"
import { makeDialect, rejectOptions } from "./make.ts"
import { MSSQL_REFUSED } from "./refused.ts"
import type { Dialect } from "./types.ts"

export interface MssqlOptions {
  /** The oldest SQL Server you run: the product year (`2022`) or the product version (`"16.0.4135.4"`). Use the lower of the server version and the database compatibility level. The default is SQL Server 2019. */
  readonly version?: number | string
}

/**
 * Microsoft SQL Server dialect factory.
 *
 * Identifier quoting uses square brackets (`[id]`), parameter
 * placeholders are `@p0` / `@p1` / … (named), and the printer
 * handles MSSQL-only conventions: `TOP n` instead of `LIMIT`,
 * `OFFSET … FETCH NEXT … ROWS ONLY` for paging, no `LATERAL`
 * (use `OUTER APPLY` instead — emitted automatically when the
 * builder uses a subquery that would otherwise need LATERAL), no
 * `ON CONFLICT` (use `MERGE`), `BIT` for booleans, `DATETIME2`
 * for timestamps.
 *
 * ```ts
 * import { defineSchema, serial, sumak, text } from "sumak"
 * import { mssqlDialect } from "sumak/mssql"
 *
 * const schema = defineSchema({
 *   tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
 * })
 *
 * const db = sumak({ dialect: mssqlDialect(), schema })
 * ```
 *
 * Pair with the `mssql` (`node-mssql`) package via the
 * `sumak/drivers/mssql` adapter for end-to-end execution.
 */
export function mssqlDialect(options?: MssqlOptions): Dialect<"mssql"> {
  rejectOptions("mssql", options, ["version"])
  return makeDialect<"mssql">("mssql", undefined, options?.version, {
    refused: MSSQL_REFUSED,
    errors: MSSQL_ERRORS,
    columnType: mssqlColumnType,
    capabilities: () => MSSQL_CAPABILITIES,
    printer: (dialect) => new MssqlPrinter(dialect),
  })
}
