import { writeFile } from "node:fs/promises"
import { resolve } from "node:path"

import { generateSchemaCode } from "../../introspect/generate.ts"
import { introspectMssql } from "../../introspect/mssql.ts"
import { introspectMysql } from "../../introspect/mysql.ts"
import { introspectPg } from "../../introspect/pg.ts"
import { introspectSqlite } from "../../introspect/sqlite.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"

/**
 * `sumak introspect` — read the live database through the configured
 * driver, generate the TypeScript schema source, and either print it
 * to stdout (default) or write it to the configured `outFile`.
 *
 * Flags:
 *   --out <path>   override outFile
 *   --print        force stdout even when outFile is set
 *   --casing <m>   auto (default), snake_case or none: how column keys are written
 *   --roles a,b    PostgreSQL: also read these roles and their grants on the tables
 */
export async function introspectCommand(
  config: CliConfig,
  args: {
    readonly flags: Readonly<Record<string, string | boolean>>
    readonly positional: readonly string[]
  },
): Promise<void> {
  const driver = await config.driver()
  const rolesFlag = args.flags.roles
  const roles =
    typeof rolesFlag === "string"
      ? rolesFlag
          .split(",")
          .map((r) => r.trim())
          .filter((r) => r !== "")
      : []
  if (roles.length > 0 && config.dialect !== "pg") {
    throw new CliError("SUMAK_CLI_USAGE", "--roles is PostgreSQL only")
  }
  // Dispatch on dialect; each reader returns the normalised
  // IntrospectedSchema shape which generateSchemaCode turns into
  // ready-to-write sumak source.
  const schema = await (async () => {
    switch (config.dialect) {
      case "pg":
        return introspectPg(driver, {
          schema:
            config.namespaces === undefined || config.namespaces.length === 0
              ? config.namespace
              : [config.namespace ?? "public", ...config.namespaces],
          ...(roles.length === 0 ? {} : { roles }),
        })
      case "mysql":
        return introspectMysql(driver, { database: config.namespace })
      case "sqlite":
        return introspectSqlite(driver)
      case "mssql":
        return introspectMssql(driver, { schema: config.namespace })
      default:
        throw new CliError("SUMAK_CLI_USAGE", `Unknown dialect: ${String(config.dialect)}`)
    }
  })()

  const casing = args.flags.casing
  if (casing !== undefined && casing !== "auto" && casing !== "snake_case" && casing !== "none") {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      `--casing takes auto, snake_case or none, not ${String(casing)}`,
    )
  }
  const code = generateSchemaCode(schema, casing === undefined ? {} : { casing })

  const outFlag = args.flags.out
  const printFlag = args.flags.print === true
  const outFile = typeof outFlag === "string" ? outFlag : config.outFile
  if (printFlag || !outFile) {
    process.stdout.write(code)
    return
  }
  const abs = resolve(process.cwd(), outFile)
  await writeFile(abs, code, "utf8")
  process.stderr.write(`✓ wrote ${schema.tables.length} tables → ${abs}\n`)
}
