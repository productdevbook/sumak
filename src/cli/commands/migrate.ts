import { isDestructive } from "../../migrate/diff.ts"
import {
  assertRunOptions,
  planMigration,
  runPlan,
  withMigrationLock,
} from "../../migrate/runner.ts"
import type { MigrationOptions } from "../../migrate/runner.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import { migrationDriver, resolveSchema } from "../schema-source.ts"
import {
  planOptions,
  printWarnings,
  readLive,
  removalList,
  requireDestructive,
  requireLossyRebuild,
} from "./live.ts"

/**
 * `sumak migrate` — diff the live database against the TypeScript
 * schema and apply the difference. Mirrors the in-process
 * `applyMigration()` API exactly; the CLI is a thin wrapper.
 *
 * Subcommands:
 *   sumak migrate          (apply — same as `migrate up`)
 *   sumak migrate up       (apply — explicit)
 *   sumak migrate plan     (print SQL without running it)
 *
 * Only objects the schema declares are managed: a live view, function, trigger, policy or
 * row level security setting is left alone unless the schema is a `defineSchema` that lists
 * that kind. Dropping anything the schema does not contain needs --allow-destructive.
 *
 * Flags:
 *   --allow-destructive   permit dropping live objects the schema does not contain
 *   --no-transaction      disable the BEGIN/COMMIT wrapper (on sqlite only with --no-lock)
 *   --no-lock             skip the migration lock, also one the config sets
 *   --recreate-views      drop and create again each existing view that cannot be compared
 */
export async function migrateCommand(
  config: CliConfig,
  args: {
    readonly flags: Readonly<Record<string, string | boolean>>
    readonly positional: readonly string[]
  },
): Promise<void> {
  const sub = args.positional[0] ?? "up"
  if (sub !== "up" && sub !== "plan") {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      `Unknown migrate subcommand: ${sub}. Expected \`up\` or \`plan\`.`,
    )
  }

  const driver = await migrationDriver(config)
  const { db, desired } = await resolveSchema(config, driver)

  const allowDestructive = args.flags["allow-destructive"] === true
  const transaction =
    typeof args.flags.transaction === "boolean" ? args.flags.transaction : undefined
  const locking = lockOptions(config, args.flags.lock)
  const { ddlLockTimeoutMs } = config.migrate ?? {}
  const searchPath = config.dialect === "pg" ? config.namespace : undefined

  if (sub === "plan") {
    const live = await readLive(config, db, desired, args.flags)
    printWarnings(live)
    const plan = planMigration(db, live.before, desired, planOptions(config))
    if (plan.steps.length === 0) {
      process.stdout.write("-- no changes\n")
      return
    }
    for (let i = 0; i < plan.steps.length; i++) {
      const node = plan.nodes[i]!
      const step = plan.steps[i]!
      process.stdout.write(`-- ${node.type}\n`)
      if (isDestructive(node)) process.stdout.write("-- destructive\n")
      process.stdout.write(`${step.sql};\n\n`)
    }
    if (live.removals.length > 0) {
      process.stderr.write(
        `⚠ plan drops objects the schema does not contain; \`migrate up\` needs --allow-destructive:\n${removalList(live)}\n`,
      )
    }
    return
  }

  assertRunOptions(db, { transaction, ddlLockTimeoutMs, ...locking })

  await withMigrationLock(
    db,
    async (on, left) => {
      const live = await readLive(config, on, desired, args.flags)
      printWarnings(live)
      requireDestructive(live, allowDestructive)
      const plan = planMigration(on, live.before, desired, planOptions(config))
      requireLossyRebuild(plan, allowDestructive)
      const result = await runPlan(on, plan, {
        ...(transaction === undefined ? {} : { transaction }),
        ...left,
        ddlLockTimeoutMs,
        searchPath,
      })
      if (result.applied === 0) {
        process.stderr.write("✓ schema already up to date\n")
        return
      }
      process.stderr.write(`✓ applied ${result.applied} step(s)\n`)
    },
    locking,
  )
}

/** The flag wins over the config: `--no-lock` takes none, `--lock` turns `lock: false` back on. */
function lockOptions(
  config: CliConfig,
  flag: string | boolean | undefined,
): Pick<MigrationOptions, "lock" | "lockTimeoutMs"> {
  if (flag === false) return { lock: false }
  const { lock = "advisory", lockTimeoutMs } = config.migrate ?? {}
  return { lock: flag === true && lock === false ? "advisory" : lock, lockTimeoutMs }
}
