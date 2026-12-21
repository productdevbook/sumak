import { isDestructive } from "../../migrate/diff.ts"
import type { SchemaLike } from "../../migrate/diff.ts"
import { isBlocking } from "../../migrate/lint.ts"
import type { Finding } from "../../migrate/lint.ts"
import { planOrReason } from "../../migrate/live-differences.ts"
import { readLiveSchema } from "../../migrate/live.ts"
import type { LiveSchema } from "../../migrate/live.ts"
import type { MigrationOptions, MigrationPlan } from "../../migrate/runner.ts"
import type { Sumak } from "../../sumak.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import type { Flags } from "./run-options.ts"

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

/**
 * Read the live database to say whether it differs. `recreateViews` plans a DROP and a CREATE for
 * a view that cannot be compared, which is no difference anybody can remove.
 */
export const readLiveToCompare = (
  config: CliConfig,
  db: Sumak<any, any>,
  desired: SchemaLike,
): Promise<LiveSchema> => readLive(config, db, desired, { "recreate-views": false })

export function printWarnings(live: LiveSchema): void {
  for (const w of live.warnings) process.stderr.write(`warning: ${w}\n`)
}

export function printFindings(findings: readonly Finding[]): void {
  for (const f of findings) {
    process.stderr.write(`${f.severity}: ${f.code}: ${f.message}. Safer: ${f.safe}\n`)
  }
}

/** Whether `--fail-on warning` is given and a finding is a warning. */
export const failsOnWarning = (flags: Flags, findings: readonly Finding[]): boolean =>
  flags["fail-on"] !== undefined && findings.some((f) => f.severity === "warning")

export function requireFailOn({ "fail-on": level }: Flags): void {
  if (level === undefined || level === "warning") return
  throw new CliError("SUMAK_CLI_USAGE", `--fail-on takes warning, got "${String(level)}"`)
}

export function printSteps(
  { nodes, steps }: MigrationPlan,
  findings: readonly Finding[] = [],
): void {
  const blocking = new Set(findings.filter((f) => isBlocking(f, nodes[f.step])).map((f) => f.step))
  for (const [i, step] of steps.entries()) {
    const node = nodes[i]!
    process.stdout.write(`-- ${node.type}${blocking.has(i) ? " [blocking]" : ""}\n`)
    if (isDestructive(node)) process.stdout.write("-- destructive\n")
    process.stdout.write(`${step.sql};\n\n`)
  }
}

/** Print what `make` plans, or why it can plan nothing; false when there is no difference. */
export function printDifference(make: () => MigrationPlan): boolean {
  const plan = planOrReason(make)
  if (typeof plan === "string") process.stdout.write(`-- ${plan.replaceAll("\n", "\n-- ")}\n`)
  else printSteps(plan)
  return typeof plan === "string" || plan.steps.length > 0
}

export function removalList(live: LiveSchema): string {
  return live.removals.map((r) => `  - ${r}`).join("\n")
}

/** The plan options that come from the config. */
export function planOptions(config: CliConfig): MigrationOptions {
  const { enumRebuild, safe, concurrentIndexes } = config.migrate ?? {}
  return {
    allowDestructive: true,
    ...(enumRebuild === undefined ? {} : { enumRebuild }),
    ...(safe === undefined ? {} : { safe }),
    ...(concurrentIndexes === undefined ? {} : { concurrentIndexes }),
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
