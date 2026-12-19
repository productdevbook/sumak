import type { SchemaLike } from "../../migrate/diff.ts"
import { readLiveSchema } from "../../migrate/live.ts"
import type { LiveSchema } from "../../migrate/live.ts"
import type { Sumak } from "../../sumak.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"

/** Read the live database for `migrate` and `generate`. */
export async function readLive(
  config: CliConfig,
  db: Sumak<any, any>,
  desired: SchemaLike,
): Promise<LiveSchema> {
  return readLiveSchema(db, desired, {
    namespace: config.namespace,
    ...(config.namespaces === undefined ? {} : { namespaces: config.namespaces }),
  })
}

export function printWarnings(live: LiveSchema): void {
  for (const w of live.warnings) process.stderr.write(`warning: ${w}\n`)
}

export function removalList(live: LiveSchema): string {
  return live.removals.map((r) => `  - ${r}`).join("\n")
}

export function requireDestructive(live: LiveSchema, allowDestructive: boolean): void {
  if (live.removals.length === 0 || allowDestructive) return
  throw new CliError(
    "SUMAK_CLI_REFUSED",
    `the database has objects the schema does not contain; nothing was changed. Pass --allow-destructive to drop them:\n${removalList(live)}`,
  )
}
