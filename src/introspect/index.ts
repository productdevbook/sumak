import type { Driver } from "../driver/types.ts"
import { InvalidArgumentError, UnsupportedDialectFeatureError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { generateSchemaCode } from "./generate.ts"
import { introspectMssql } from "./mssql.ts"
import { introspectMysql } from "./mysql.ts"
import { introspectPg } from "./pg.ts"
import { introspectSqlite } from "./sqlite.ts"
import type { IntrospectedSchema } from "./types.ts"

/**
 * Introspect the schema reachable through `driver`, dispatched on
 * `dialect`. Each dialect has a dedicated introspector under
 * `src/introspect/<name>.ts` — this is the umbrella entry point.
 *
 * ```ts
 * import { Pool } from "pg"
 * import { pgDriver } from "sumak/drivers/pg"
 * import { generateSchemaCode, introspect } from "sumak/introspect"
 *
 * const schema = await introspect(pgDriver(new Pool()), "pg", { schema: "public" })
 * const code = generateSchemaCode(schema) // ready-to-write .ts source
 * ```
 */
export async function introspect(
  driver: Driver,
  dialect: SQLDialect,
  options: {
    schema?: string | readonly string[]
    database?: string
    /** PostgreSQL: the roles to read, and their grants on the introspected tables. */
    roles?: readonly string[]
  } = {},
): Promise<IntrospectedSchema> {
  if (dialect !== "pg" && (options.roles?.length ?? 0) > 0) {
    throw new UnsupportedDialectFeatureError(dialect, "introspecting roles")
  }
  switch (dialect) {
    case "pg":
      return introspectPg(driver, {
        schema: options.schema,
        ...(options.roles === undefined ? {} : { roles: options.roles }),
      })
    case "mysql":
      return introspectMysql(driver, { database: options.database })
    case "sqlite":
      return introspectSqlite(driver)
    case "mssql":
      return introspectMssql(driver, { schema: single(options.schema) })
  }
}

function single(schema: string | readonly string[] | undefined): string | undefined {
  if (typeof schema === "object") {
    throw new InvalidArgumentError("introspect: several schemas are read on PostgreSQL only")
  }
  return schema
}

export { generateSchemaCode, introspectMssql, introspectMysql, introspectPg, introspectSqlite }
export type { GenerateOptions } from "./generate.ts"
export type {
  IntrospectedColumn,
  IntrospectedEnum,
  IntrospectedFunction,
  IntrospectedFunctionArg,
  IntrospectedGrant,
  IntrospectedPolicy,
  IntrospectedRole,
  IntrospectedSchema,
  IntrospectedSequence,
  IntrospectedTable,
  IntrospectedTrigger,
  IntrospectedView,
} from "./types.ts"
