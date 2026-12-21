import { rm } from "node:fs/promises"
import { resolve } from "node:path"

import { baselineName, replacedIds } from "../../migrate/files.ts"
import { planMigration } from "../../migrate/runner.ts"
import { schemaOfSnapshot } from "../../migrate/snapshot.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import {
  checkedFiles,
  checkedSnapshots,
  migrationsDir,
  readMigrationFiles,
  removeSnapshot,
} from "../migration-files.ts"
import { resolveSchema } from "../schema-source.ts"
import { baselineText, writeMigration } from "./generate.ts"
import type { Flags } from "./run-options.ts"

/**
 * `sumak migrate squash --through <id>`: put one baseline, written from the snapshot of `id`, in
 * the place of the files up to it. It opens no database; `up` then brings each history along.
 */
export async function squash(config: CliConfig, flags: Flags): Promise<number> {
  const { through } = flags
  if (typeof through !== "string" || !/^\d{14}$/.test(through)) {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      "migrate squash needs --through <id>, the 14 digits a migration file begins with",
    )
  }
  const dir = migrationsDir(config)
  const { db } = await resolveSchema(config)
  const dialect = db.dialect.name
  const files = await checkedFiles(await readMigrationFiles(dir), dialect)
  const { snapshots } = await checkedSnapshots(dir, dialect, files)
  const last = snapshots.find((s) => s.id === through)
  if (last === undefined) {
    const known = snapshots.map((s) => s.id).sort()
    throw new CliError(
      "SUMAK_CLI_USAGE",
      `${through} has no snapshot to write a baseline from; ${known.length === 0 ? "no migration has one" : `these have: ${known.join(", ")}`}`,
    )
  }
  const replaced = files.filter((f) => f.id <= through)
  if (replaced.length < 2) {
    process.stdout.write("no changes\n")
    return 0
  }

  const written = new Map(snapshots.flatMap((s) => Object.entries(s.files)))
  const manual = replaced.filter((f) => written.get(f.name) !== f.checksum)
  if (manual.length > 0 && flags["drop-manual"] !== true) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `these files were edited or written by hand, and a baseline has only what the schema says; nothing was changed. Pass --drop-manual to leave their own statements out:\n${manual.map((f) => `  - ${f.name}`).join("\n")}`,
    )
  }

  const name = baselineName(through)
  // A database may never have seen the baseline that is replaced here, so its ids are kept.
  const ids = [...new Set(replaced.flatMap((f) => [...replacedIds(f), f.id]))].sort()
  const plan = planMigration(db, {}, schemaOfSnapshot(last.schema))
  await writeMigration(dir, {
    dialect,
    id: through,
    parent: null,
    files: [{ name, text: baselineText(plan, ids) }],
    schema: last.schema,
    others: files.filter((f) => f.id > through),
  })
  for (const file of replaced) if (file.name !== name) await rm(resolve(dir, file.name))
  for (const { id } of snapshots) if (id < through) await removeSnapshot(dir, id)
  process.stderr.write(`✓ ${name} replaces ${replaced.length} files\n`)
  return 0
}
