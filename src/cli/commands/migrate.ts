import { isDestructive } from "../../migrate/diff.ts"
import { parseFiles } from "../../migrate/files.ts"
import { fileMigrator, readRows } from "../../migrate/migrator.ts"
import type { MigratorOptions, NamedStatus } from "../../migrate/migrator.ts"
import {
  assertRunOptions,
  planMigration,
  runPlan,
  withMigrationLock,
} from "../../migrate/runner.ts"
import type { MigrationOptions } from "../../migrate/runner.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import {
  checkedFiles,
  checkedSnapshot,
  migrationsDir,
  readMigrationFiles,
  writeSum,
} from "../migration-files.ts"
import { migrationDriver, resolveSchema } from "../schema-source.ts"
import { generateMigration } from "./generate.ts"
import {
  planOptions,
  printWarnings,
  readLive,
  removalList,
  requireDestructive,
  requireLossyRebuild,
} from "./live.ts"

type Flags = Readonly<Record<string, string | boolean>>

interface Subcommand {
  readonly flags: readonly string[]
  /** Resolves to the exit code. */
  readonly run: (config: CliConfig, flags: Flags) => Promise<number>
}

const SUBCOMMANDS: Readonly<Record<string, Subcommand>> = {
  generate: {
    flags: ["name", "allow-destructive"],
    run: async (config, flags) => {
      await generateMigration(config, flags)
      return 0
    },
  },
  up: { flags: ["lock", "allow-unordered"], run: up },
  status: { flags: [], run: status },
  check: { flags: [], run: check },
  hash: { flags: [], run: hash },
  push: { flags: ["allow-destructive", "transaction", "lock", "recreate-views"], run: push },
  plan: { flags: ["allow-destructive", "recreate-views"], run: plan },
}

/**
 * `sumak migrate <subcommand>`. `generate`, `up`, `status`, `check` and `hash` work on the
 * migration files; `push` and `plan` compare the live database with the schema and record nothing.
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
  return command.run(config, args.flags)
}

const searchPathOf = (config: CliConfig): string | undefined =>
  config.dialect === "pg" ? config.namespace : undefined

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

async function migrator(
  config: CliConfig,
  options: MigratorOptions,
): Promise<ReturnType<typeof fileMigrator>> {
  const { db } = await resolveSchema(config, await migrationDriver(config))
  return fileMigrator(db, { ...options, searchPath: searchPathOf(config) })
}

/** Check the files against `sumak.sum` and the snapshots against each other, without a database. */
async function check(config: CliConfig): Promise<number> {
  const dir = migrationsDir(config)
  const { db } = await resolveSchema(config)
  const files = await checkedFiles(await readMigrationFiles(dir), db.dialect.name)
  await checkedSnapshot(dir, db.dialect.name, files)
  process.stdout.write(`${files.length} checked\n`)
  return 0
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
  const { nodes, steps } = planMigration(db, live.before, desired, planOptions(config))
  if (steps.length === 0) {
    process.stdout.write("-- no changes\n")
    return 0
  }
  for (const [i, step] of steps.entries()) {
    const node = nodes[i]!
    process.stdout.write(`-- ${node.type}\n`)
    if (isDestructive(node)) process.stdout.write("-- destructive\n")
    process.stdout.write(`${step.sql};\n\n`)
  }
  if (live.removals.length > 0) {
    process.stderr.write(
      `⚠ plan drops objects the schema does not contain; \`migrate push\` needs --allow-destructive:\n${removalList(live)}\n`,
    )
  }
  return 0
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

/** The flag wins over the config: `--no-lock` takes none, `--lock` turns `lock: false` back on. */
function lockOptions(
  config: CliConfig,
  flag: string | boolean | undefined,
): Pick<MigrationOptions, "lock" | "lockTimeoutMs"> {
  if (flag === false) return { lock: false }
  const { lock = "advisory", lockTimeoutMs } = config.migrate ?? {}
  return { lock: flag === true && lock === false ? "advisory" : lock, lockTimeoutMs }
}
