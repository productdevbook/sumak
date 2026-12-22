import { access, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

import { generateSchemaCode } from "../../introspect/generate.ts"
import { introspect } from "../../introspect/index.ts"
import { echo } from "../../utils/quote.ts"
import type { Flags } from "../args.ts"
import { valueOf } from "../args.ts"
import { needsDriver } from "../context.ts"
import type { Context } from "../context.ts"
import { CliError } from "../errors.ts"

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

/** A checkout on Windows can have CRLF; undefined when there is no such file. */
async function textOf(path: string): Promise<string | undefined> {
  if (!(await exists(path))) return undefined
  return (await readFile(path, "utf8")).replaceAll("\r\n", "\n")
}

/**
 * `sumak introspect`: read the live database through the driver of the app's instance and write the
 * TypeScript source of its schema to `--out`, else `introspect.outFile`, else stdout.
 */
export async function introspectCommand(ctx: Context, flags: Flags): Promise<number> {
  const { config, dialect, io, out, appDriver } = ctx
  const outFile = valueOf(flags, "out") ?? config.introspect?.outFile
  const checks = flags.check === true
  if (checks && (outFile === undefined || flags.print === true)) {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      "introspect --check compares a file: pass --out <path> or set introspect.outFile, and leave out --print",
    )
  }
  const target = flags.print === true ? undefined : outFile
  if (target && !checks && flags.force !== true && (await exists(resolve(io.cwd, target)))) {
    throw new CliError("SUMAK_CLI_REFUSED", `${target} exists; pass --force to overwrite it`)
  }

  const roles =
    valueOf(flags, "roles")
      ?.split(",")
      .map((r) => r.trim())
      .filter((r) => r !== "") ??
    config.introspect?.roles ??
    []
  if (roles.length > 0 && dialect !== "pg") {
    throw new CliError("SUMAK_CLI_USAGE", "--roles is PostgreSQL only")
  }
  const casing = flags.casing ?? config.introspect?.casing
  if (casing !== undefined && casing !== "auto" && casing !== "snake_case" && casing !== "none") {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      `--casing takes auto, snake_case or none, not ${echo(casing)}`,
    )
  }
  const { include, exclude, schemas, types } = config.introspect ?? {}
  if (appDriver === undefined) throw needsDriver()
  const schema = await introspect(appDriver, dialect, {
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
  for (const message of schema.warnings ?? []) out.warning(message)
  const code = generateSchemaCode(schema, {
    onWarning: out.warning,
    ...(casing === undefined ? {} : { casing }),
    ...(types === undefined ? {} : { types }),
  })

  if (!target) {
    out.data(code)
    return 0
  }
  const abs = resolve(io.cwd, target)
  if (checks) {
    const written = await textOf(abs)
    if (written === code) return 0
    out.note(
      `${target} ${written === undefined ? "does not exist" : "differs from the database"}; sumak introspect --force writes it`,
    )
    return 2
  }
  await writeFile(abs, code, "utf8")
  out.note(`wrote ${schema.tables.length} tables to ${abs}`)
  return 0
}
