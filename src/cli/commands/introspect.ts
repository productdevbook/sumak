import { access, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

import { generateSchemaCode } from "../../introspect/generate.ts"
import { introspect } from "../../introspect/index.ts"
import type { CliConfig } from "../config.ts"
import { loadDialect } from "../dialect.ts"
import { CliError } from "../errors.ts"

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

/**
 * `sumak introspect` — read the live database through the configured
 * driver, generate the TypeScript schema source, and either print it
 * to stdout (default) or write it to the configured `outFile`.
 *
 * Flags:
 *   --out <path>   override outFile
 *   --force        overwrite the output file when it exists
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
  loadDialect(config.dialect)
  const outFlag = args.flags.out
  const outFile = typeof outFlag === "string" ? outFlag : config.outFile
  const target = args.flags.print === true ? undefined : outFile
  if (target && args.flags.force !== true && (await exists(resolve(process.cwd(), target)))) {
    throw new CliError("SUMAK_CLI_REFUSED", `${target} exists; pass --force to overwrite it`)
  }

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
  const casing = args.flags.casing
  if (casing !== undefined && casing !== "auto" && casing !== "snake_case" && casing !== "none") {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      `--casing takes auto, snake_case or none, not ${String(casing)}`,
    )
  }
  const { include, exclude, schemas, types } = config.introspect ?? {}
  const driver = await config.driver()
  const schema = await introspect(driver, config.dialect, {
    ...(config.namespace === undefined
      ? {}
      : { schema: config.namespace, database: config.namespace }),
    ...(config.namespaces === undefined || config.namespaces.length === 0
      ? {}
      : { schema: [config.namespace ?? "public", ...config.namespaces] }),
    ...(roles.length === 0 ? {} : { roles }),
    ...(include === undefined ? {} : { include }),
    ...(exclude === undefined ? {} : { exclude }),
    ...(schemas === undefined ? {} : { schemas }),
  })
  const warn = (message: string): void => {
    process.stderr.write(`warning: ${message}\n`)
  }
  for (const message of schema.warnings ?? []) warn(message)
  const code = generateSchemaCode(schema, {
    onWarning: warn,
    ...(casing === undefined ? {} : { casing }),
    ...(types === undefined ? {} : { types }),
  })

  if (!target) {
    process.stdout.write(code)
    return
  }
  const abs = resolve(process.cwd(), target)
  await writeFile(abs, code, "utf8")
  process.stderr.write(`✓ wrote ${schema.tables.length} tables → ${abs}\n`)
}
