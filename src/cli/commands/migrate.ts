import { isDestructive } from "../../migrate/diff.ts"
import {
  assertRunOptions,
  planMigration,
  runPlan,
  withMigrationLock,
} from "../../migrate/runner.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import { resolveSchema } from "../schema-source.ts"
import { printWarnings, readLive, removalList, requireDestructive } from "./live.ts"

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
 *   --no-lock             skip the advisory lock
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

  const driver = await config.driver()
  const { db, desired } = await resolveSchema(config, driver)

  const allowDestructive = args.flags["allow-destructive"] === true
  const transaction =
    typeof args.flags.transaction === "boolean" ? args.flags.transaction : undefined
  const useLock = args.flags.lock !== false
  const searchPath = config.dialect === "pg" ? config.namespace : undefined

  if (sub === "plan") {
    const live = await readLive(config, db, desired)
    printWarnings(live)
    const plan = planMigration(db, live.before, desired, { allowDestructive: true })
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

  assertRunOptions(db, { transaction, lock: useLock })

  const apply = async (on: typeof db): Promise<void> => {
    const live = await readLive(config, on, desired)
    printWarnings(live)
    requireDestructive(live, allowDestructive)
    const plan = planMigration(on, live.before, desired, { allowDestructive: true })
    const result = await runPlan(on, plan, {
      ...(transaction === undefined ? {} : { transaction }),
      lock: false,
      searchPath,
    })
    if (result.applied === 0) {
      process.stderr.write("✓ schema already up to date\n")
      return
    }
    process.stderr.write(`✓ applied ${result.applied} step(s)\n`)
  }

  if (useLock) await withMigrationLock(db, apply)
  else await apply(db)
}
