import { liveDifferences } from "../../migrate/live-differences.ts"
import { fileMigrator } from "../../migrate/migrator.ts"
import { planMigration } from "../../migrate/runner.ts"
import type { SnapshotFile } from "../../migrate/snapshot-file.ts"
import { schemaOfSnapshot } from "../../migrate/snapshot.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import {
  checkedFiles,
  checkedSnapshot,
  migrationsDir,
  readMigrationFiles,
} from "../migration-files.ts"
import { migrationDriver, resolveSchema } from "../schema-source.ts"
import { planOptions, printDifference, printWarnings, readLiveToCompare } from "./live.ts"
import { searchPathOf } from "./run-options.ts"
import type { Flags } from "./run-options.ts"

/**
 * `sumak migrate check`: the files against `sumak.sum`, the snapshots against each other and the
 * newest one against the schema, without a database. `--against live` compares the database with
 * the newest snapshot instead of the schema. A difference is exit code 2.
 */
export async function check(config: CliConfig, flags: Flags): Promise<number> {
  const { against } = flags
  if (against !== undefined && against !== "live") {
    throw new CliError("SUMAK_CLI_USAGE", `--against takes live, not ${String(against)}`)
  }
  const dir = migrationsDir(config)
  const { db, desired } = await resolveSchema(config)
  const files = await checkedFiles(await readMigrationFiles(dir), db.dialect.name)
  const newest = await checkedSnapshot(dir, db.dialect.name, files)
  if (against === "live") return checkLive(config, newest)

  const differs = printDifference(() =>
    planMigration(db, newest?.schema ?? {}, desired, planOptions(config)),
  )
  if (differs) {
    process.stderr.write(
      "the schema has changes no migration file makes; sumak migrate generate --name <name> writes them\n",
    )
    return 2
  }
  process.stdout.write(`${files.length} checked\n`)
  return 0
}

async function checkLive(config: CliConfig, newest: SnapshotFile | undefined): Promise<number> {
  if (newest === undefined) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      "there is no snapshot to compare the database with; sumak migrate generate writes one with each file",
    )
  }
  const { db, desired } = await resolveSchema(config, await migrationDriver(config))
  const files = await readMigrationFiles(migrationsDir(config))
  const states = await fileMigrator(db, { files, searchPath: searchPathOf(config) }).status()
  const open = states.filter((s) => s.status !== "applied")
  if (open.length > 0) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `the database is compared after every migration file is applied:\n${open.map((s) => `  - ${s.status} ${s.name}`).join("\n")}`,
    )
  }
  const made = schemaOfSnapshot(newest.schema, desired)
  const live = await readLiveToCompare(config, db, made)
  printWarnings(live)
  const lines = liveDifferences(db, live, made)
  for (const line of lines) process.stdout.write(`${line}\n`)
  if (lines.length > 0) return 2
  process.stdout.write(`${states.length} checked\n`)
  return 0
}
