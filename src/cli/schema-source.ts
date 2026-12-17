import type { Driver } from "../driver/types.ts"
import type { SchemaLike } from "../migrate/diff.ts"
import { isSchema } from "../schema/define-schema.ts"
import { sumak, Sumak } from "../sumak.ts"
import type { SumakConfig } from "./config.ts"
import { loadDialect } from "./dialect.ts"
import { CliError } from "./errors.ts"

export interface ResolvedSchema {
  readonly desired: SchemaLike
  readonly db: Sumak<any>
}

/**
 * Turn whatever `config.schema()` returned into the value the diff compares against and a
 * `Sumak` bound to the driver. A `defineSchema()` value is kept whole, and so is the one a
 * `sumak({ schema })` instance was built from, so enums, views, functions, triggers, rls and
 * policies are not dropped on the way.
 */
export async function resolveSchema(config: SumakConfig, driver: Driver): Promise<ResolvedSchema> {
  const value = await config.schema()
  const dialect = loadDialect(config.dialect)
  if (isSchema(value)) {
    return { desired: value, db: sumak({ dialect, driver, schema: value }) }
  }
  if (value instanceof Sumak) {
    const desired = value._declaredSchema ?? (value._schema as SchemaLike)
    return { desired, db: new Sumak(dialect, [], value._schema, { driver }) }
  }
  const tables = (value as { tables?: unknown } | null)?.tables
  if (tables === null || typeof tables !== "object") {
    throw new CliError(
      "schema() must return a defineSchema() value, a { tables } object or a sumak() instance.",
    )
  }
  return { desired: tables as SchemaLike, db: sumak({ dialect, driver, tables: tables as any }) }
}
