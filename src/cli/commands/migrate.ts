import { assertDataFits } from "../../migrate/data-checks.ts"
import { isDestructive } from "../../migrate/diff.ts"
import { parseFiles } from "../../migrate/files.ts"
import type { Finding } from "../../migrate/lint.ts"
import type { LiveSchema } from "../../migrate/live.ts"
import { readRows } from "../../migrate/migrator.ts"
import type { NamedStatus } from "../../migrate/migrator.ts"
import {
  assertRunOptions,
  planMigration,
  runPlan,
  withMigrationLock,
} from "../../migrate/runner.ts"
import type { MigrationPlan } from "../../migrate/runner.ts"
import type { Sumak } from "../../sumak.ts"
import type { Flags } from "../args.ts"
import type { Context } from "../context.ts"
import { CliError } from "../errors.ts"
import { checkedFiles, migrationsDir, readMigrationFiles, writeSum } from "../migration-files.ts"
import type { Output } from "../output.ts"
import { baseline } from "./baseline.ts"
import { check } from "./check.ts"
import { requireConsent } from "./consent.ts"
import { generateMigration } from "./generate.ts"
import {
  failsOnWarning,
  findingsOf,
  planOptions,
  printFindings,
  printSteps,
  printWarnings,
  readLive,
  removalList,
  requireDestructive,
  requireFailOn,
  requireLossyRebuild,
} from "./live.ts"
import {
  countDropped,
  destructiveCount,
  headOf,
  marksOf,
  printDropped,
  summaryOf,
} from "./plan-summary.ts"
import type { Dropped } from "./plan-summary.ts"
import { askRenames, openRenames, refuseOpen, renamesOf } from "./renames.ts"
import type { OpenRenames } from "./renames.ts"
import { lockOptions, migrator, searchPathOf } from "./run-options.ts"
import { squash } from "./squash.ts"
import { verify } from "./verify.ts"

type Run = (ctx: Context, flags: Flags) => Promise<number>

const SUBCOMMANDS: Readonly<Record<string, Run>> = {
  generate: async (ctx, flags) => {
    await generateMigration(ctx, flags)
    return 0
  },
  up,
  status,
  check,
  hash,
  verify,
  baseline,
  squash,
  push,
  plan,
}

/**
 * `sumak migrate <subcommand>`. `push` and `plan` compare the live database with the schema and
 * record nothing; the others work on the migration files. Resolves to the exit code.
 *
 * `push` manages only objects the schema declares: a live view, function, trigger, policy or
 * row level security setting is left alone unless the schema is a `defineSchema` that lists
 * that kind. Dropping anything the schema does not contain needs --allow-destructive.
 */
export async function migrateCommand(ctx: Context, name: string, flags: Flags): Promise<number> {
  requireFailOn(flags)
  return SUBCOMMANDS[name]!(ctx, flags)
}

async function up(ctx: Context, flags: Flags): Promise<number> {
  const { config, dialect, out } = ctx
  const dir = migrationsDir(ctx)
  const files = await readMigrationFiles(dir)
  // `up` was once what `push` is; a deploy that still counts on it must not pass.
  if ((await checkedFiles(files, dialect)).length === 0) {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      `no migration files in ${dir}. \`sumak migrate generate --name <name>\` writes one; \`sumak migrate push\` changes the live database to the schema without files.`,
    )
  }
  const run = await migrator(ctx, {
    files,
    allowUnordered: flags["allow-unordered"] === true,
    ddlLockTimeoutMs: config.migrate?.ddlLockTimeoutMs,
    ...lockOptions(ctx, flags.lock),
  })
  if (flags.yes !== true) {
    const statements = await run.pending()
    const destructive = statements.filter((s) => s.destructive)
    for (const { file, sql } of destructive) out.note(`${file}: ${headOf(sql)} [destructive]`)
    if (destructive.length > 0) {
      await requireConsent(ctx, {
        statements: statements.length,
        destructive: destructive.length,
      })
    }
  }
  const applied = await run.up()
  for (const { name } of applied) out.note(name)
  out.data(`${applied.length} applied\n`)
  return 0
}

const BAD: readonly NamedStatus["status"][] = ["failed", "modified", "missing"]

async function status(ctx: Context): Promise<number> {
  const { out } = ctx
  const files = await readMigrationFiles(migrationsDir(ctx))
  const found = await (await migrator(ctx, { files })).status()
  for (const s of found) out.data(`${s.status} ${s.name}\n`)
  for (const s of found) {
    if (s.error !== undefined) out.warning(s.error.message)
  }
  return found.some((s) => BAD.includes(s.status)) ? 1 : 0
}

async function hash(ctx: Context): Promise<number> {
  const dir = migrationsDir(ctx)
  const files = await parseFiles(await readMigrationFiles(dir), ctx.dialect)
  if (files.length === 0) {
    ctx.out.note(`no migration files in ${dir}`)
    return 0
  }
  await writeSum(dir, files)
  ctx.out.note(`wrote sumak.sum for ${files.length} file(s)`)
  return 0
}

async function plan(ctx: Context, flags: Flags): Promise<number> {
  const { desired, out } = ctx
  const db = await ctx.connect()
  const renames = renamesOf(ctx, flags)
  const live = await readLive(ctx, db, desired, flags, renames)
  const open = openRenames(ctx, live.before, renames)
  if (open !== undefined) refuseOpen(open)
  printWarnings(out, live)
  const planned = planMigration(db, live.before, desired, planOptions(ctx, renames))
  await assertDataFits(db, planned.nodes, searchPathOf(ctx))
  const findings = findingsOf(planned, db.dialect)
  printFindings(out, findings)
  const dropped = await countDropped(db, planned.nodes, searchPathOf(ctx))
  if (flags.json === true) printJson(out, planned, live, findings, dropped)
  else if (planned.steps.length === 0) out.data("-- no changes\n")
  else printSteps(out, planned, findings)
  printDropped(out, dropped)
  if (planned.steps.length > 0) out.note(summaryOf(planned))
  if (live.removals.length > 0) {
    out.note(
      `plan drops objects the schema does not contain; \`migrate push\` needs --allow-destructive:\n${removalList(live)}`,
    )
  }
  if (failsOnWarning(flags, findings)) return 1
  return flags.check === true && planned.steps.length > 0 ? 2 : 0
}

function printJson(
  out: Output,
  planned: MigrationPlan,
  live: LiveSchema,
  findings: readonly Finding[],
  dropped: readonly Dropped[],
): void {
  const steps = planned.steps.map(({ sql }, i) => {
    const node = planned.nodes[i]!
    const drops = dropped
      .filter((d) => d.step === i)
      .map(({ step: _step, unknown: _unknown, ...drop }) => drop)
    return {
      sql,
      kind: node.type,
      destructive: isDestructive(node),
      ...(drops.length === 0 ? {} : { drops }),
    }
  })
  const { removals, warnings } = live
  out.data(`${JSON.stringify({ steps, removals, warnings, findings })}\n`)
}

/**
 * Plan and run under the migration lock. When a step loses data and nobody agreed yet, the lock is
 * given back for the question, and what is planned after it must be what was shown.
 */
async function push(ctx: Context, flags: Flags): Promise<number> {
  const { config, desired, out } = ctx
  const db = await ctx.connect()
  const allowDestructive = flags["allow-destructive"] === true
  const transaction = typeof flags.transaction === "boolean" ? flags.transaction : undefined
  const locking = lockOptions(ctx, flags.lock)
  const { ddlLockTimeoutMs } = config.migrate ?? {}
  const searchPath = searchPathOf(ctx)
  assertRunOptions(db, { transaction, ddlLockTimeoutMs, ...locking })

  let renames = renamesOf(ctx, flags)
  const planOn = (on: Sumak<any, any>, live: LiveSchema): MigrationPlan =>
    planMigration(on, live.before, desired, planOptions(ctx, renames))
  const run = async (
    on: Sumak<any, any>,
    planned: MigrationPlan,
    left: ReturnType<typeof lockOptions>,
  ): Promise<void> => {
    const result = await runPlan(on, planned, {
      ...(transaction === undefined ? {} : { transaction }),
      ...left,
      ddlLockTimeoutMs,
      searchPath,
    })
    out.note(
      result.applied === 0 ? "schema already up to date" : `applied ${result.applied} step(s)`,
    )
  }

  const first = async (
    on: Sumak<any, any>,
    left: ReturnType<typeof lockOptions>,
  ): Promise<
    { planned: MigrationPlan; findings: readonly Finding[] } | OpenRenames | undefined
  > => {
    const live = await readLive(ctx, on, desired, flags, renames)
    const open = openRenames(ctx, live.before, renames)
    if (open !== undefined) return open
    printWarnings(out, live)
    if ((await readRows(on, { searchPath })).size > 0) {
      out.warning("this database has migration history; push is not recorded in it")
    }
    requireDestructive(live, allowDestructive)
    const planned = planOn(on, live)
    requireLossyRebuild(planned, allowDestructive)
    const findings = findingsOf(planned, on.dialect)
    printFindings(out, findings)
    if (planned.hasDestructiveSteps) {
      if (flags.yes !== true) return { planned, findings }
      printDropped(out, await countDropped(on, planned.nodes, searchPath))
    }
    await run(on, planned, left)
    return undefined
  }
  let shown = await withMigrationLock(db, first, locking)
  // Nothing holds the lock while a question is open, so the database is read again after it.
  while (shown !== undefined && "pairs" in shown) {
    renames = await askRenames(ctx, shown, renames)
    shown = await withMigrationLock(db, first, locking)
  }
  if (shown === undefined) return 0

  const { planned, findings } = shown
  await assertDataFits(db, planned.nodes, searchPath)
  const marks = marksOf(planned, findings)
  for (const [i, { sql }] of planned.steps.entries()) {
    out.note(`${i + 1}. ${headOf(sql)}${marks(i)}`)
  }
  printDropped(out, await countDropped(db, planned.nodes, searchPath))
  out.note(summaryOf(planned))
  await requireConsent(ctx, {
    statements: planned.steps.length,
    destructive: destructiveCount(planned),
  })
  await withMigrationLock(
    db,
    async (on, left) => {
      const again = planOn(on, await readLive(ctx, on, desired, flags, renames))
      if (!sameSteps(planned, again)) {
        throw new CliError(
          "SUMAK_CLI_REFUSED",
          "the database changed while waiting; nothing was applied",
        )
      }
      await run(on, again, left)
    },
    locking,
  )
  return 0
}

const sameSteps = (a: MigrationPlan, b: MigrationPlan): boolean =>
  a.steps.length === b.steps.length && a.steps.every(({ sql }, i) => sql === b.steps[i]!.sql)
