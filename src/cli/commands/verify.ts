import { assertDataFits } from "../../migrate/data-checks.ts"
import { checksumOf } from "../../migrate/files.ts"
import { userTables } from "../../migrate/history.ts"
import { planOrReason } from "../../migrate/live-differences.ts"
import { fileMigrator } from "../../migrate/migrator.ts"
import type { FileCheck } from "../../migrate/migrator.ts"
import { MigrationStepError, planMigration, stepGroups } from "../../migrate/runner.ts"
import { schemaOfSnapshot } from "../../migrate/snapshot.ts"
import type { Sumak } from "../../sumak.ts"
import type { CliConfig } from "../config.ts"
import { CliError, errorText } from "../errors.ts"
import {
  checkedFiles,
  migrationsDir,
  readMigrationFiles,
  readSnapshots,
} from "../migration-files.ts"
import { migrationDriver, resolveSchema } from "../schema-source.ts"
import { fileText } from "./generate.ts"
import { planOptions, printDifference, printWarnings, readLiveToCompare } from "./live.ts"
import { lockOptions, searchPathOf } from "./run-options.ts"
import type { Flags } from "./run-options.ts"

/**
 * `sumak migrate verify`: run the pending files in one transaction and roll it back, and count the
 * rows a file `migrate generate` wrote would fail on, also for one that is not rehearsed. With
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
  }).rehearse(await dataCheck(config, db))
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

/**
 * What `assertDataFits` reads for the files of a `generate`, made from its two snapshots. A file
 * with another text was edited, and may fill the rows itself; only running it can tell.
 */
async function dataCheck(config: CliConfig, db: Sumak<any, any>): Promise<FileCheck> {
  const snapshots = await readSnapshots(migrationsDir(config), db.dialect.name)
  const byId = new Map(snapshots.map((s) => [s.id, s]))
  const checked = new Set<string>()
  return async (tx, file) => {
    const snapshot = snapshots.find((s) => Object.hasOwn(s.files, file.name))
    if (snapshot === undefined || checked.has(snapshot.id)) return
    checked.add(snapshot.id)
    const before = snapshot.parent === null ? {} : byId.get(snapshot.parent)?.schema
    if (before === undefined) return
    const plan = planOrReason(() =>
      planMigration(db, before, schemaOfSnapshot(snapshot.schema), planOptions(config)),
    )
    if (typeof plan === "string") return
    const first = Object.keys(snapshot.files).sort().indexOf(file.name)
    const groups = stepGroups(plan).slice(first)
    const same =
      groups[0] !== undefined && (await checksumOf(fileText(groups[0]))) === file.checksum
    if (!same) return
    await assertDataFits(
      tx,
      groups.flatMap((g) => g.nodes),
      searchPathOf(config),
    )
  }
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
  const where = error instanceof MigrationStepError ? "" : `${file}: `
  process.stderr.write(`error: ${where}${errorText(error)}\n`)
}
