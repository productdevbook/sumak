import type { Driver } from "../driver/types.ts"
import type { SchemaLike } from "../migrate/diff.ts"
import { isSchema } from "../schema/define-schema.ts"
import { sumak, Sumak } from "../sumak.ts"
import type { CliConfig } from "./config.ts"
import { loadDialect } from "./dialect.ts"
import { CliError } from "./errors.ts"

export interface ResolvedSchema {
  readonly desired: SchemaLike
  readonly db: Sumak<any, any>
}

/** The driver of `migrate`: the direct connection when the config has one. */
export async function migrationDriver(config: CliConfig): Promise<Driver> {
  return (config.migrate?.driver ?? config.driver)()
}

/**
 * Turn whatever `config.schema()` returned into the value the diff compares against and a
 * `Sumak` bound to the driver; `migrate generate` needs none. A `defineSchema()` value is kept whole, and so is the one a
 * `sumak({ schema })` instance was built from, so enums, views, functions, triggers, rls and
 * policies are not dropped on the way. An instance also brings its dialect: the server version
 * and the MariaDB flavor.
 */
export async function resolveSchema(config: CliConfig, driver?: Driver): Promise<ResolvedSchema> {
  const value = await config.schema()
  const connected = driver === undefined ? {} : { driver }
  const dialect = loadDialect(config.dialect)
  if (isSchema(value)) {
    return { desired: value, db: sumak({ dialect, schema: value, ...connected }) }
  }
  if (value instanceof Sumak) {
    const name = value.dialectName()
    if (name !== config.dialect) {
      throw new CliError(
        "SUMAK_CLI_CONFIG",
        `schema() returned a sumak() instance for ${name}, but the config says dialect: "${config.dialect}".`,
      )
    }
    return {
      desired: value.definition,
      db: sumak({ dialect: value.dialect, schema: value.definition, ...connected }),
    }
  }
  throw new CliError(
    "SUMAK_CLI_CONFIG",
    "schema() must return a defineSchema() value or a sumak() instance.",
  )
}
