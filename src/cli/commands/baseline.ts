import { MigrationHistoryError } from "../../migrate/file-errors.ts"
import { baselineName } from "../../migrate/files.ts"
import { HISTORY_TABLE } from "../../migrate/history-table.ts"
import { userTables } from "../../migrate/history.ts"
import { fileMigrator, readRows } from "../../migrate/migrator.ts"
import { planMigration } from "../../migrate/runner.ts"
import { serializeSchema } from "../../migrate/snapshot.ts"
import { BASELINE } from "../../migrate/split-sql.ts"
import { compileGlobs } from "../../utils/globs.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import {
  checkedFiles,
  checkedSnapshot,
  migrationsDir,
  readMigrationFiles,
} from "../migration-files.ts"
import { migrationDriver, resolveSchema } from "../schema-source.ts"
import { baselineText, idOf, writeMigration } from "./generate.ts"
import { planOptions, printDifference, printWarnings, readLiveToCompare } from "./live.ts"
import { lockOptions, searchPathOf } from "./run-options.ts"

/**
 * `sumak migrate baseline`: take over a database that has its tables already. Without files it
 * writes the first one from the schema, which must be what the database is; in both cases that
 * file is recorded as applied and not run.
 */
export async function baseline(config: CliConfig): Promise<number> {
  const dir = migrationsDir(config)
  const files = await checkedFiles(await readMigrationFiles(dir), config.dialect)
  const { db, desired } = await resolveSchema(config, await migrationDriver(config))
  const searchPath = searchPathOf(config)
  const rows = await readRows(db, { searchPath })
  const excludedBy = compileGlobs(config.migrate?.exclude ?? [], "exclude")
  let [first] = files

  if (first === undefined) {
    const dialect = db.dialect.name
    await checkedSnapshot(dir, dialect, files)
    const [known] = rows.values()
    if (known !== undefined) {
      throw new MigrationHistoryError(
        `the database has applied ${known.name}, and there is no file in ${dir}`,
      )
    }
    const live = await readLiveToCompare(config, db, desired)
    printWarnings(live)
    if (printDifference(() => planMigration(db, live.before, desired, planOptions(config)))) {
      throw new CliError(
        "SUMAK_CLI_REFUSED",
        "the database differs from the schema by the steps above; nothing was written. A baseline says that the two are equal: change the schema, or the database, until sumak migrate plan has no changes",
      )
    }
    const plan = planMigration(db, {}, desired, planOptions(config))
    if (plan.steps.length === 0) {
      process.stdout.write("no changes\n")
      return 0
    }
    const id = idOf(new Date())
    await writeMigration(dir, {
      dialect,
      id,
      parent: null,
      files: [{ name: baselineName(id), text: baselineText(plan) }],
      schema: serializeSchema(desired, db.dialect),
      others: [],
    })
    ;[first] = await checkedFiles(await readMigrationFiles(dir), config.dialect)
  } else if (!first.headers.includes(BASELINE)) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `${first.name} is the first migration file and no baseline; sumak migrate up applies the files in ${dir}`,
    )
  } else if (
    rows.size === 0 &&
    (await userTables(db)).every((t) => t === HISTORY_TABLE || excludedBy(t) !== undefined)
  ) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `the database has no table, so ${first.name} has to run there: use sumak migrate up`,
    )
  }

  const migrator = fileMigrator(db, {
    files: [],
    searchPath,
    ddlLockTimeoutMs: config.migrate?.ddlLockTimeoutMs,
    ...lockOptions(config),
  })
  const recorded = await migrator.record(first!)
  if (recorded) process.stderr.write(`✓ ${first!.name} recorded without running it\n`)
  process.stdout.write(`${recorded ? 1 : 0} applied\n`)
  return 0
}
