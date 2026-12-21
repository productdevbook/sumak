import { fileMigrator } from "../../migrate/migrator.ts"
import type { MigratorOptions } from "../../migrate/migrator.ts"
import type { MigrationOptions } from "../../migrate/runner.ts"
import type { CliConfig } from "../config.ts"
import { migrationDriver, resolveSchema } from "../schema-source.ts"

export type Flags = Readonly<Record<string, string | boolean>>

export const searchPathOf = (config: CliConfig): string | undefined =>
  config.dialect === "pg" ? config.namespace : undefined

export async function migrator(
  config: CliConfig,
  options: MigratorOptions,
): Promise<ReturnType<typeof fileMigrator>> {
  const { db } = await resolveSchema(config, await migrationDriver(config))
  return fileMigrator(db, { ...options, searchPath: searchPathOf(config) })
}

/** The flag wins over the config: `--no-lock` takes none, `--lock` turns `lock: false` back on. */
export function lockOptions(
  config: CliConfig,
  flag?: string | boolean,
): Pick<MigrationOptions, "lock" | "lockTimeoutMs"> {
  if (flag === false) return { lock: false }
  const { lock = "advisory", lockTimeoutMs } = config.migrate ?? {}
  return { lock: flag === true && lock === false ? "advisory" : lock, lockTimeoutMs }
}
