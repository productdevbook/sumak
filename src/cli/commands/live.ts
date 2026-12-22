import type { DialectLike } from "../../dialect/types.ts"
import type { SchemaLike } from "../../migrate/diff.ts"
import { lintPlan } from "../../migrate/lint.ts"
import type { Finding } from "../../migrate/lint.ts"
import { planOrReason } from "../../migrate/live-differences.ts"
import { readLiveSchema } from "../../migrate/live.ts"
import type { LiveSchema } from "../../migrate/live.ts"
import type { MigrationOptions, MigrationPlan } from "../../migrate/runner.ts"
import type { Sumak } from "../../sumak.ts"
import { quote } from "../../utils/quote.ts"
import type { Flags } from "../args.ts"
import type { Context } from "../context.ts"
import { CliError } from "../errors.ts"
import type { Output } from "../output.ts"
import { marksOf } from "./plan-summary.ts"
import { renamesOf } from "./renames.ts"
import type { Renames } from "./renames.ts"

/** Read the live database for `migrate push` and `plan`. */
export async function readLive(
  { config }: Pick<Context, "config">,
  db: Sumak<any, any>,
  desired: SchemaLike,
  flags: Flags,
  renames?: Renames,
): Promise<LiveSchema> {
  const { exclude, schemas, recreateViews } = config.migrate ?? {}
  const flag = flags["recreate-views"]
  return readLiveSchema(db, desired, {
    namespace: config.namespace,
    ...(config.namespaces === undefined ? {} : { namespaces: config.namespaces }),
    ...(exclude === undefined ? {} : { exclude }),
    ...(schemas === undefined ? {} : { schemas }),
    ...(renames === undefined
      ? {}
      : { renames: { columns: { ...renames.columns }, tables: { ...renames.tables } } }),
    recreateViews: typeof flag === "boolean" ? flag : recreateViews === true,
  })
}

/**
 * Read the live database to say whether it differs. `recreateViews` plans a DROP and a CREATE for
 * a view that cannot be compared, which is no difference anybody can remove.
 */
export const readLiveToCompare = (
  ctx: Pick<Context, "config">,
  db: Sumak<any, any>,
  desired: SchemaLike,
): Promise<LiveSchema> => readLive(ctx, db, desired, { "recreate-views": false })

export function printWarnings(out: Output, live: LiveSchema): void {
  for (const w of live.warnings) out.warning(w)
}

/** What `lintPlan` finds. A likely rename is left out: the command had it decided before the plan. */
export const findingsOf = (plan: MigrationPlan, dialect: DialectLike): readonly Finding[] =>
  lintPlan(plan, { dialect }).filter((f) => f.code !== "rename-candidate")

export function printFindings(out: Output, findings: readonly Finding[]): void {
  for (const f of findings) {
    const text = `${f.code}: ${f.message}. Safer: ${f.safe}`
    if (f.severity === "warning") out.warning(text)
    else out.note(`${f.severity}: ${text}`)
  }
}

/** Whether `--fail-on warning` is given and a finding is a warning. */
export const failsOnWarning = (flags: Flags, findings: readonly Finding[]): boolean =>
  flags["fail-on"] !== undefined && findings.some((f) => f.severity === "warning")

export function requireFailOn({ "fail-on": level }: Flags): void {
  if (level === undefined || level === "warning") return
  throw new CliError("SUMAK_CLI_USAGE", `--fail-on takes warning, got ${quote(String(level))}`)
}

export function printSteps(
  out: Output,
  plan: MigrationPlan,
  findings: readonly Finding[] = [],
): void {
  const marks = marksOf(plan, findings)
  for (const [i, step] of plan.steps.entries()) {
    out.data(`-- ${plan.nodes[i]!.type}${marks(i)}\n${step.sql};\n\n`)
  }
}

/** Print what `make` plans, or why it can plan nothing; false when there is no difference. */
export function printDifference(out: Output, make: () => MigrationPlan): boolean {
  const plan = planOrReason(make)
  if (typeof plan === "string") out.data(`-- ${plan.replaceAll("\n", "\n-- ")}\n`)
  else printSteps(out, plan)
  return typeof plan === "string" || plan.steps.length > 0
}

export function removalList(live: LiveSchema): string {
  return live.removals.map((r) => `  - ${r}`).join("\n")
}

/** The plan options that come from the config, with the renames of the flags when there are any. */
export function planOptions(
  { config }: Pick<Context, "config">,
  { columns, tables }: Renames = renamesOf({ config }),
): MigrationOptions {
  const { enumRebuild, safe, concurrentIndexes, typeMigrations, backfill } = config.migrate ?? {}
  return {
    allowDestructive: true,
    renames: { columns: { ...columns }, tables: { ...tables } },
    ...(typeMigrations === undefined ? {} : { typeMigrations }),
    ...(backfill === undefined ? {} : { backfill }),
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
