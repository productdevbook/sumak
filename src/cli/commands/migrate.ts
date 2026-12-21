import { assertDataFits } from "../../migrate/data-checks.ts"
import { isDestructive } from "../../migrate/diff.ts"
import { parseFiles } from "../../migrate/files.ts"
import { lintPlan } from "../../migrate/lint.ts"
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
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import { checkedFiles, migrationsDir, readMigrationFiles, writeSum } from "../migration-files.ts"
import { migrationDriver, resolveSchema } from "../schema-source.ts"
import { baseline } from "./baseline.ts"
import { check } from "./check.ts"
import { generateMigration } from "./generate.ts"
import {
  failsOnWarning,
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
import { lockOptions, migrator, searchPathOf } from "./run-options.ts"
import type { Flags } from "./run-options.ts"
import { squash } from "./squash.ts"
import { verify } from "./verify.ts"

interface Subcommand {
  readonly flags: readonly string[]
  /** Resolves to the exit code. */
  readonly run: (config: CliConfig, flags: Flags) => Promise<number>
}

const SUBCOMMANDS: Readonly<Record<string, Subcommand>> = {
  generate: {
    flags: ["name", "allow-destructive", "fail-on"],
    run: async (config, flags) => {
      await generateMigration(config, flags)
      return 0
    },
  },
  up: { flags: ["lock", "allow-unordered"], run: up },
  status: { flags: [], run: status },
  check: { flags: ["against"], run: check },
  hash: { flags: [], run: hash },
  verify: { flags: ["shadow"], run: verify },
  baseline: { flags: [], run: baseline },
  squash: { flags: ["through", "drop-manual"], run: squash },
  push: { flags: ["allow-destructive", "transaction", "lock", "recreate-views"], run: push },
  plan: { flags: ["allow-destructive", "recreate-views", "json", "fail-on"], run: plan },
}

/**
 * `sumak migrate <subcommand>`. `push` and `plan` compare the live database with the schema and
 * record nothing; the others work on the migration files.
 *
 * `push` manages only objects the schema declares: a live view, function, trigger, policy or
 * row level security setting is left alone unless the schema is a `defineSchema` that lists
 * that kind. Dropping anything the schema does not contain needs --allow-destructive.
 */
export async function migrateCommand(
  config: CliConfig,
  args: { readonly flags: Flags; readonly positional: readonly string[] },
): Promise<number> {
  const name = args.positional[0]
  const command = name === undefined ? undefined : SUBCOMMANDS[name]
  if (command === undefined) {
    const given =
      name === undefined ? "migrate needs a subcommand" : `Unknown migrate subcommand: ${name}`
    throw new CliError(
      "SUMAK_CLI_USAGE",
      `${given}. Expected ${Object.keys(SUBCOMMANDS).join(", ")}.`,
    )
  }
  for (const flag of Object.keys(args.flags)) {
    if (flag === "config" || command.flags.includes(flag)) continue
    const takes = Object.keys(SUBCOMMANDS).filter((c) => SUBCOMMANDS[c]!.flags.includes(flag))
    const hint = takes.length === 0 ? "" : `; it is one of migrate ${takes.join(", ")}`
    throw new CliError("SUMAK_CLI_USAGE", `--${flag} is not a flag of migrate ${name}${hint}`)
  }
  requireFailOn(args.flags)
  return command.run(config, args.flags)
}

async function up(config: CliConfig, flags: Flags): Promise<number> {
  const dir = migrationsDir(config)
  const files = await readMigrationFiles(dir)
  // `up` was once what `push` is; a deploy that still counts on it must not pass.
  if ((await checkedFiles(files, config.dialect)).length === 0) {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      `no migration files in ${dir}. \`sumak migrate generate --name <name>\` writes one; \`sumak migrate push\` changes the live database to the schema without files.`,
    )
  }
  const applied = await (
    await migrator(config, {
      files,
      allowUnordered: flags["allow-unordered"] === true,
      ddlLockTimeoutMs: config.migrate?.ddlLockTimeoutMs,
      ...lockOptions(config, flags.lock),
    })
  ).up()
  for (const { name } of applied) process.stderr.write(`✓ ${name}\n`)
  process.stdout.write(`${applied.length} applied\n`)
  return 0
}

const BAD: readonly NamedStatus["status"][] = ["failed", "modified", "missing"]

async function status(config: CliConfig): Promise<number> {
  const files = await readMigrationFiles(migrationsDir(config))
  const found = await (await migrator(config, { files })).status()
  for (const s of found) process.stdout.write(`${s.status} ${s.name}\n`)
  for (const s of found) {
    if (s.error !== undefined) process.stderr.write(`warning: ${s.error.message}\n`)
  }
  return found.some((s) => BAD.includes(s.status)) ? 1 : 0
}

async function hash(config: CliConfig): Promise<number> {
  const dir = migrationsDir(config)
  const files = await parseFiles(await readMigrationFiles(dir), config.dialect)
  if (files.length === 0) {
    process.stderr.write(`no migration files in ${dir}\n`)
    return 0
  }
  await writeSum(dir, files)
  process.stderr.write(`✓ wrote sumak.sum for ${files.length} file(s)\n`)
  return 0
}

async function plan(config: CliConfig, flags: Flags): Promise<number> {
  const { db, desired } = await resolveSchema(config, await migrationDriver(config))
  const live = await readLive(config, db, desired, flags)
  printWarnings(live)
  const planned = planMigration(db, live.before, desired, planOptions(config))
  await assertDataFits(db, planned.nodes, searchPathOf(config))
  const findings = lintPlan(planned, { dialect: db.dialect })
  printFindings(findings)
  if (flags.json === true) printJson(planned, live, findings)
  else if (planned.steps.length === 0) process.stdout.write("-- no changes\n")
  else printSteps(planned, findings)
  if (live.removals.length > 0) {
    process.stderr.write(
      `⚠ plan drops objects the schema does not contain; \`migrate push\` needs --allow-destructive:\n${removalList(live)}\n`,
    )
  }
  return failsOnWarning(flags, findings) ? 1 : 0
}

function printJson(planned: MigrationPlan, live: LiveSchema, findings: readonly Finding[]): void {
  const steps = planned.steps.map(({ sql }, i) => {
    const node = planned.nodes[i]!
    return { sql, kind: node.type, destructive: isDestructive(node) }
  })
  const { removals, warnings } = live
  process.stdout.write(`${JSON.stringify({ steps, removals, warnings, findings })}\n`)
}

async function push(config: CliConfig, flags: Flags): Promise<number> {
  const { db, desired } = await resolveSchema(config, await migrationDriver(config))
  const allowDestructive = flags["allow-destructive"] === true
  const transaction = typeof flags.transaction === "boolean" ? flags.transaction : undefined
  const locking = lockOptions(config, flags.lock)
  const { ddlLockTimeoutMs } = config.migrate ?? {}
  const searchPath = searchPathOf(config)
  assertRunOptions(db, { transaction, ddlLockTimeoutMs, ...locking })

  await withMigrationLock(
    db,
    async (on, left) => {
      const live = await readLive(config, on, desired, flags)
      printWarnings(live)
      if ((await readRows(on, { searchPath })).size > 0) {
        process.stderr.write(
          "warning: this database has migration history; push is not recorded in it\n",
        )
      }
      requireDestructive(live, allowDestructive)
      const planned = planMigration(on, live.before, desired, planOptions(config))
      requireLossyRebuild(planned, allowDestructive)
      printFindings(lintPlan(planned, { dialect: on.dialect }))
      const result = await runPlan(on, planned, {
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
  return 0
}
