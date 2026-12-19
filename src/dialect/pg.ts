import { PgPrinter } from "../printer/pg.ts"
import type { Dialect } from "./types.ts"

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
 * const db = sumak({ dialect: pgDialect(), schema })
 * ```
 *
 * Pair with a `pg` (`node-postgres`) or `postgres` (`postgres.js`) driver
 * via the `sumak/drivers/pg` adapter for end-to-end execution.
 */
export function pgDialect(): Dialect<"pg"> {
  return {
    name: "pg",
    transactionalDdl: true,
    createPrinter() {
      return new PgPrinter()
    },
  }
}
