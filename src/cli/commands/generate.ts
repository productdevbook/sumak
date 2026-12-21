import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

import { InvalidMigrationPlanError } from "../../errors.ts"
import { isDestructive } from "../../migrate/diff.ts"
import { checksumOf } from "../../migrate/files.ts"
import { isRebuild } from "../../migrate/run-rebuild.ts"
import { planMigration, stepGroups } from "../../migrate/runner.ts"
import type { StepGroup } from "../../migrate/runner.ts"
import { snapshotFile } from "../../migrate/snapshot-file.ts"
import { serializeSchema } from "../../migrate/snapshot.ts"
import { DESTRUCTIVE, NO_TRANSACTION, REBUILD, STATEMENT } from "../../migrate/split-sql.ts"
import type { CliConfig } from "../config.ts"
import { CliError } from "../errors.ts"
import {
  checkedFiles,
  checkedSnapshot,
  migrationsDir,
  readMigrationFiles,
  writeSnapshot,
  writeSum,
} from "../migration-files.ts"
import { resolveSchema } from "../schema-source.ts"
import { planOptions } from "./live.ts"

const NAME = /^[a-z0-9_]+$/

/**
 * `sumak migrate generate --name <name>`: compare the newest snapshot with the schema and write
 * the difference as migration files, the snapshot after them and `sumak.sum`. It opens no database.
 */
export async function generateMigration(
  config: CliConfig,
  flags: Readonly<Record<string, string | boolean>>,
): Promise<void> {
  const { name } = flags
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      "migrate generate needs --name <name> of a-z, 0-9 and _, for example --name add_posts",
    )
  }
  const { db, desired } = await resolveSchema(config)
  const dialect = db.dialect.name
  const dir = migrationsDir(config)
  const files = await checkedFiles(await readMigrationFiles(dir), dialect)
  const newest = await checkedSnapshot(dir, dialect, files)

  const plan = planMigration(db, newest?.schema ?? {}, desired, planOptions(config))
  if (plan.steps.length === 0) {
    process.stdout.write("no changes\n")
    return
  }
  if (plan.hasDestructiveSteps && flags["allow-destructive"] !== true) {
    const list = plan.steps.filter((_, i) => isDestructive(plan.nodes[i]!)).map((s) => s.sql)
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `the migration has destructive statements; nothing was written. Pass --allow-destructive to write them:\n${list.map((s) => `  - ${s}`).join("\n")}`,
    )
  }

  let id = [...files.map((f) => f.id), newest?.id ?? ""].reduce((a, b) => (a > b ? a : b), "")
  const now = idOf(new Date())
  const written: { name: string; checksum: string; text: string }[] = []
  for (const group of stepGroups(plan)) {
    id = written.length === 0 && now > id ? now : idAfter(id)
    const text = fileText(group)
    written.push({ name: `${id}_${name}.sql`, checksum: await checksumOf(text), text })
  }

  await mkdir(dir, { recursive: true })
  for (const file of written) await writeFile(resolve(dir, file.name), file.text, "utf8")
  await writeSnapshot(
    dir,
    snapshotFile({
      dialect,
      id,
      parent: newest?.id ?? null,
      files: Object.fromEntries(written.map((f) => [f.name, f.checksum])),
      schema: serializeSchema(desired, db.dialect),
    }),
  )
  await writeSum(dir, [...files, ...written])
  for (const file of written) process.stderr.write(`✓ wrote ${resolve(dir, file.name)}\n`)
}

function fileText(group: StepGroup): string {
  const headers = [
    ...(group.mode === "none" ? [NO_TRANSACTION] : []),
    ...(group.nodes.some(isRebuild) ? [REBUILD] : []),
  ]
  const statements = group.steps.map(({ sql, params }, i) => {
    if (params.length > 0) {
      throw new InvalidMigrationPlanError(
        `a migration file has no parameters, and this statement binds a value; write the value into the SQL text: ${sql}`,
      )
    }
    if (sql.split("\n").some((line) => line.startsWith("-- sumak:"))) {
      throw new InvalidMigrationPlanError(
        `a statement cannot have a line that starts with "-- sumak:" in a migration file: ${sql}`,
      )
    }
    const text = sql.trimEnd().replace(/;$/, "")
    const end = /--[^\n]*$/.test(text) ? "\n;" : ";"
    return `${isDestructive(group.nodes[i]!) ? DESTRUCTIVE : STATEMENT}\n${text}${end}\n`
  })
  return [...headers.map((h) => `${h}\n`), ...statements].join("")
}

const idOf = (date: Date): string => date.toISOString().replaceAll(/\D/g, "").slice(0, 14)

/** One second after `id`; a hand-made id that is no time gets the next number. */
function idAfter(id: string): string {
  const [, y, mo, d, h, mi, s] = /^(....)(..)(..)(..)(..)(..)$/.exec(id)!.map(Number)
  const next = new Date(Date.UTC(y!, mo! - 1, d, h, mi, s! + 1))
  const time = Number.isNaN(next.getTime()) ? "" : idOf(next)
  return time > id ? time : String(BigInt(id) + 1n).padStart(14, "0")
}
