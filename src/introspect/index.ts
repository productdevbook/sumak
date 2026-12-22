import { unsupportedForm } from "../dialect/features.ts"
import type { Driver } from "../driver/types.ts"
import { InvalidArgumentError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { filterIntrospected } from "./filter.ts"
import { generateSchemaCode } from "./generate.ts"
import { introspectMssql } from "./mssql.ts"
import { introspectMysql } from "./mysql.ts"
import { matchingNamespaces } from "./pg-namespaces.ts"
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
 *
 * // without another service's tables, except one
 * await introspect(pgDriver(new Pool()), "pg", {
 *   exclude: ["other_svc_*", "!other_svc_shared"],
 * })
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
    /**
     * The tables and views to read, as patterns on their `defineSchema` keys (`name`, or
     * `namespace.name` outside the first namespace). `*` is any run of characters, a leading
     * `!` takes back an earlier match, and the last match wins. Default: all of them.
     */
    include?: readonly string[]
    /** The tables and views to leave out, applied after `include`. */
    exclude?: readonly string[]
    /** PostgreSQL: patterns that select the namespaces to read besides `schema`. */
    schemas?: readonly string[]
  } = {},
): Promise<IntrospectedSchema> {
  return filterIntrospected(await read(driver, dialect, options), options)
}

async function read(
  driver: Driver,
  dialect: SQLDialect,
  options: NonNullable<Parameters<typeof introspect>[2]>,
): Promise<IntrospectedSchema> {
  if (dialect !== "pg" && options.schemas !== undefined) {
    throw unsupportedForm(dialect, "selecting several schemas", ["pg"])
  }
  if (dialect !== "pg" && (options.roles?.length ?? 0) > 0) {
    throw unsupportedForm(dialect, "introspecting roles", ["pg"])
  }
  switch (dialect) {
    case "pg":
      return introspectPg(driver, {
        schema:
          options.schemas === undefined
            ? options.schema
            : await selectedNamespaces(driver, options.schema, options.schemas),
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

async function selectedNamespaces(
  driver: Driver,
  schema: string | readonly string[] | undefined,
  patterns: readonly string[],
): Promise<string[]> {
  const first = typeof schema === "object" ? schema : [schema ?? "public"]
  return [...new Set([...first, ...(await matchingNamespaces(driver, patterns))])]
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
