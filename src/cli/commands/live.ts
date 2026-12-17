import type { Driver } from "../../driver/types.ts"
import { introspectMssql } from "../../introspect/mssql.ts"
import { introspectMysql } from "../../introspect/mysql.ts"
import type { SchemaLike } from "../../migrate/diff.ts"
import { readLiveSchema } from "../../migrate/live.ts"
import type { LiveSchema } from "../../migrate/live.ts"
import type { Sumak } from "../../sumak.ts"
import type { SumakConfig } from "../config.ts"
import { CliError } from "../errors.ts"

/**
 * Read the live database for `migrate` and `generate`. MySQL and MSSQL can only start from an
 * empty database for now; anything else would be diffed against nothing and re-create every table.
 */
export async function readLive(
  config: SumakConfig,
  db: Sumak<any>,
  driver: Driver,
  desired: SchemaLike,
): Promise<LiveSchema> {
  if (config.dialect === "mysql" || config.dialect === "mssql") {
    const live =
      config.dialect === "mysql"
        ? await introspectMysql(driver, { database: config.namespace })
        : await introspectMssql(driver, { schema: config.namespace })
    if (live.tables.length > 0) {
      throw new CliError(
        `migrating a non-empty database is not supported yet on ${config.dialect}: found ${live.tables.length} existing table(s). Run migrate against an empty database.`,
      )
    }
    return { before: {}, removals: [], warnings: [] }
  }
  return readLiveSchema(db, desired, { namespace: config.namespace })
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
    `the database has objects the schema does not contain; nothing was changed. Pass --allow-destructive to drop them:\n${removalList(live)}`,
  )
}
