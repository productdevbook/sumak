import { liveDifferences } from "../../migrate/live-differences.ts"
import { fileMigrator } from "../../migrate/migrator.ts"
import { planMigration } from "../../migrate/runner.ts"
import type { SnapshotFile } from "../../migrate/snapshot-file.ts"
import { schemaOfSnapshot } from "../../migrate/snapshot.ts"
import { echo } from "../../utils/quote.ts"
import type { Flags } from "../args.ts"
import type { Context } from "../context.ts"
import { CliError } from "../errors.ts"
import {
  checkedFiles,
  checkedSnapshot,
  migrationsDir,
  readMigrationFiles,
} from "../migration-files.ts"
import { planOptions, printDifference, printWarnings, readLiveToCompare } from "./live.ts"
import { searchPathOf } from "./run-options.ts"

/**
 * `sumak migrate check`: the files against `sumak.sum`, the snapshots against each other and the
 * newest one against the schema, without a database. `--against live` compares the database with
 * the newest snapshot instead of the schema. A difference is exit code 2.
 */
export async function check(ctx: Context, flags: Flags): Promise<number> {
  const { desired, dialect, out } = ctx
  const { against } = flags
  if (against !== undefined && against !== "live") {
    throw new CliError("SUMAK_CLI_USAGE", `--against takes live, not ${echo(against)}`)
  }
  const dir = migrationsDir(ctx)
  const files = await checkedFiles(await readMigrationFiles(dir), dialect)
  const newest = await checkedSnapshot(dir, dialect, files)
  if (against === "live") return checkLive(ctx, newest)

  const differs = printDifference(out, () =>
    planMigration(ctx.offline, newest?.schema ?? {}, desired, planOptions(ctx)),
  )
  if (differs) {
    out.note(
      "the schema has changes no migration file makes; sumak migrate generate --name <name> writes them",
    )
    return 2
  }
  out.data(`${files.length} checked\n`)
  return 0
}

async function checkLive(ctx: Context, newest: SnapshotFile | undefined): Promise<number> {
  const { desired, out } = ctx
  if (newest === undefined) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      "there is no snapshot to compare the database with; sumak migrate generate writes one with each file",
    )
  }
  const db = await ctx.connect()
  const files = await readMigrationFiles(migrationsDir(ctx))
  const states = await fileMigrator(db, { files, searchPath: searchPathOf(ctx) }).status()
  const open = states.filter((s) => s.status !== "applied")
  if (open.length > 0) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `the database is compared after every migration file is applied:\n${open.map((s) => `  - ${s.status} ${s.name}`).join("\n")}`,
    )
  }
  const made = schemaOfSnapshot(newest.schema, desired)
  const live = await readLiveToCompare(ctx, db, made)
  printWarnings(out, live)
  const lines = liveDifferences(db, live, made)
  for (const line of lines) out.data(`${line}\n`)
  if (lines.length > 0) return 2
  out.data(`${states.length} checked\n`)
  return 0
}
