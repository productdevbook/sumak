import { userTables } from "../../migrate/history.ts"
import { fileMigrator } from "../../migrate/migrator.ts"
import { MigrationStepError, planMigration } from "../../migrate/runner.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import { checkedFiles, migrationsDir, readMigrationFiles } from "../migration-files.ts"
import { migrationDriver, resolveSchema } from "../schema-source.ts"
import { planOptions, printDifference, printWarnings, readLiveToCompare } from "./live.ts"
import { lockOptions, searchPathOf } from "./run-options.ts"
import type { Flags } from "./run-options.ts"

/**
 * `sumak migrate verify`: run the pending files in one transaction and roll it back. With
 * `--shadow` every file is applied to an empty database of its own, which must then be the schema.
 */
export async function verify(config: CliConfig, flags: Flags): Promise<number> {
  const dir = migrationsDir(config)
  const files = await readMigrationFiles(dir)
  if ((await checkedFiles(files, config.dialect)).length === 0) {
    throw new CliError("SUMAK_CLI_USAGE", `no migration files in ${dir}`)
  }
  if (flags.shadow === true) return verifyShadow(config, files)

  if (config.dialect === "mysql") {
    throw new CliError("SUMAK_CLI_REFUSED", "cannot rehearse: mysql DDL commits")
  }
  const { db } = await resolveSchema(config, await migrationDriver(config))
  const { rehearsed, notRehearsed, failure } = await fileMigrator(db, {
    files,
    searchPath: searchPathOf(config),
    ddlLockTimeoutMs: config.migrate?.ddlLockTimeoutMs,
    ...lockOptions(config),
  }).rehearse()
  for (const name of rehearsed) process.stderr.write(`✓ ${name}\n`)
  if (failure !== undefined) {
    printFailure(failure.error, failure.file)
    return 1
  }
  if (notRehearsed.length > 0) {
    process.stderr.write(`not rehearsed: ${notRehearsed.join(", ")}\n`)
  }
  process.stdout.write(`${rehearsed.length} rehearsed\n`)
  return 0
}

async function verifyShadow(
  config: CliConfig,
  files: Awaited<ReturnType<typeof readMigrationFiles>>,
): Promise<number> {
  const open = config.migrate?.shadow
  if (open === undefined) {
    throw new CliError(
      "SUMAK_CLI_CONFIG",
      "migrate verify --shadow needs migrate.shadow in the config, a driver for an empty database",
    )
  }
  const { db, desired } = await resolveSchema(config, await open())
  const [table] = await userTables(db)
  if (table !== undefined) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `the shadow database has the table "${table}"; it must have none, and sumak drops nothing in it`,
    )
  }
  let applied: number
  try {
    // Nobody else uses the database.
    const migrator = fileMigrator(db, { files, searchPath: searchPathOf(config), lock: false })
    applied = (await migrator.up()).length
  } catch (error) {
    if (!(error instanceof MigrationStepError)) throw error
    printFailure(error)
    return 1
  }
  // On MySQL the namespace is a database, and the files went into the one of the connection.
  const { namespace: _namespace, ...connected } = config
  const live = await readLiveToCompare(config.dialect === "mysql" ? connected : config, db, desired)
  printWarnings(live)
  if (printDifference(() => planMigration(db, live.before, desired, planOptions(config)))) {
    process.stderr.write(
      "the migration files do not make the schema; the steps above are missing\n",
    )
    return 2
  }
  process.stdout.write(`${applied} rehearsed\n`)
  return 0
}

function printFailure(error: unknown, file?: string): void {
  const text = (e: unknown): string => (e instanceof Error ? e.message : String(e))
  if (error instanceof MigrationStepError) {
    process.stderr.write(`error: ${error.message}\n  ${text(error.cause)}\n`)
  } else process.stderr.write(`error: ${file}: ${text(error)}\n`)
}
