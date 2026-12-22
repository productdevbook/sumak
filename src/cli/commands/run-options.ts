import { fileMigrator } from "../../migrate/migrator.ts"
import type { MigratorOptions } from "../../migrate/migrator.ts"
import type { MigrationOptions } from "../../migrate/runner.ts"
import type { Flags } from "../args.ts"
import type { Context } from "../context.ts"

export const searchPathOf = ({
  config,
  dialect,
}: Pick<Context, "config" | "dialect">): string | undefined =>
  dialect === "pg" ? config.namespace : undefined

export async function migrator(
  ctx: Context,
  options: MigratorOptions,
): Promise<ReturnType<typeof fileMigrator>> {
  return fileMigrator(await ctx.connect(), { ...options, searchPath: searchPathOf(ctx) })
}

/** The flag wins over the config: `--no-lock` takes none, `--lock` turns `lock: false` back on. */
export function lockOptions(
  { config }: Pick<Context, "config">,
  flag?: Flags[string],
): Pick<MigrationOptions, "lock" | "lockTimeoutMs"> {
  if (flag === false) return { lock: false }
  const { lock = "advisory", lockTimeoutMs } = config.migrate ?? {}
  return { lock: flag === true && lock === false ? "advisory" : lock, lockTimeoutMs }
}
