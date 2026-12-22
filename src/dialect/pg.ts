import { PG_ERRORS } from "../driver/error-readers.ts"
import { pgColumnType } from "../printer/ddl-types.ts"
import { PgPrinter } from "../printer/pg.ts"
import { PG_CAPABILITIES } from "./capabilities.ts"
import { makeDialect, rejectOptions } from "./make.ts"
import { PG_REFUSED } from "./refused.ts"
import type { Branded, Dialect } from "./types.ts"

export interface PgOptions {
  /** The oldest server you run: `17`, `"17"` or `"17.2"`. The default is PostgreSQL 15. */
  readonly version?: number | string
}

type PgKnown = ["15", "16", "17", "18", "19"]
type Major<S extends string> = S extends `${infer M}.${string}` ? M : S
type PgBrand<V extends number | string> =
  Major<`${V}`> extends infer M extends PgKnown[number] ? Branded<"pg", "", M> : "pg"

export type PgOf<O extends PgOptions> = O extends {
  readonly version: infer V extends number | string
}
  ? PgBrand<V>
  : "pg"

/**
 * PostgreSQL dialect factory.
 *
 * Identifier quoting uses double quotes (`"id"`), parameter placeholders
 * are `$1` / `$2` / …, and the printer recognises PG-only features
 * (LATERAL joins, `RETURNING`, `ON CONFLICT`, `INSERT … ON CONFLICT DO
 * UPDATE`, `WITH RECURSIVE`, array operators, JSON path access, full-text
 * search, window-frame `RANGE` / `GROUPS`, `IS DISTINCT FROM`, MERGE).
 *
 * ```ts
 * import { defineSchema, serial, sumak, text } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const schema = defineSchema({
 *   tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
 * })
 *
 * const db = sumak({ dialect: pgDialect({ version: 17 }), schema })
 * ```
 *
 * Pair with a `pg` (`node-postgres`) or `postgres` (`postgres.js`) driver
 * via the `sumak/drivers/pg` adapter for end-to-end execution.
 */
export function pgDialect<const O extends PgOptions = {}>(options?: O): Dialect<PgOf<O>> {
  rejectOptions("pg", options, ["version"])
  return makeDialect<PgOf<O>>("pg", undefined, options?.version, {
    refused: PG_REFUSED,
    errors: PG_ERRORS,
    columnType: pgColumnType,
    capabilities: () => PG_CAPABILITIES,
    printer: (dialect) => new PgPrinter(dialect),
  })
}
