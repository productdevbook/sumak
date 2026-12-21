import type { SchemaLike } from "../../migrate/diff.ts"
import { readLiveSchema } from "../../migrate/live.ts"
import type { LiveSchema } from "../../migrate/live.ts"
import type { MigrationOptions, MigrationPlan } from "../../migrate/runner.ts"
import type { Sumak } from "../../sumak.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"

/** Read the live database for `migrate push` and `plan`. */
export async function readLive(
  config: CliConfig,
  db: Sumak<any, any>,
  desired: SchemaLike,
  flags: Readonly<Record<string, string | boolean>>,
): Promise<LiveSchema> {
  const { exclude, schemas, recreateViews } = config.migrate ?? {}
  const flag = flags["recreate-views"]
  return readLiveSchema(db, desired, {
    namespace: config.namespace,
    ...(config.namespaces === undefined ? {} : { namespaces: config.namespaces }),
    ...(exclude === undefined ? {} : { exclude }),
    ...(schemas === undefined ? {} : { schemas }),
    recreateViews: typeof flag === "boolean" ? flag : recreateViews === true,
  })
}

export function printWarnings(live: LiveSchema): void {
  for (const w of live.warnings) process.stderr.write(`warning: ${w}\n`)
}

export function removalList(live: LiveSchema): string {
  return live.removals.map((r) => `  - ${r}`).join("\n")
}

/** The plan options that come from the config. */
export function planOptions(config: CliConfig): MigrationOptions {
  return {
    allowDestructive: true,
    ...(config.migrate?.enumRebuild === undefined
      ? {}
      : { enumRebuild: config.migrate.enumRebuild }),
  }
}

/** A rebuild can lose values without removing an object, so the plan has to be asked. */
export function requireLossyRebuild(plan: MigrationPlan, allowDestructive: boolean): void {
  if (allowDestructive) return
  const rebuilt = plan.nodes.flatMap((n) => {
    if (n.type === "alter_type_rename") return [`enum ${n.name}`]
    return n.type === "rebuild_copy" && n.destructive === true ? [`table ${n.from.name}`] : []
  })
  if (rebuilt.length === 0) return
  throw new CliError(
    "SUMAK_CLI_REFUSED",
    `the schema removes or reorders values of an enum, or changes a column in a way that can lose its values; nothing was changed. Pass --allow-destructive to rebuild:\n${rebuilt.map((n) => `  - ${n}`).join("\n")}`,
  )
}

export function requireDestructive(live: LiveSchema, allowDestructive: boolean): void {
  if (live.removals.length === 0 || allowDestructive) return
  throw new CliError(
    "SUMAK_CLI_REFUSED",
    `the database has objects the schema does not contain; nothing was changed. Pass --allow-destructive to drop them:\n${removalList(live)}`,
  )
}
