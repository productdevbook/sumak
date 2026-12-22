import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

import { InvalidMigrationPlanError } from "../../errors.ts"
import { isDestructive } from "../../migrate/diff.ts"
import { checksumOf } from "../../migrate/files.ts"
import { isRebuild } from "../../migrate/run-rebuild.ts"
import { planMigration, stepGroups } from "../../migrate/runner.ts"
import type { MigrationPlan, StepGroup } from "../../migrate/runner.ts"
import { snapshotFile } from "../../migrate/snapshot-file.ts"
import type { SnapshotFile } from "../../migrate/snapshot-file.ts"
import { serializeSchema } from "../../migrate/snapshot.ts"
import {
  BASELINE,
  DESTRUCTIVE,
  NO_TRANSACTION,
  REBUILD,
  REPLACES,
  STATEMENT,
  dropsForeignKey,
} from "../../migrate/split-sql.ts"
import { cutSql } from "../../utils/quote.ts"
import type { Flags } from "../args.ts"
import type { Context } from "../context.ts"
import { CliError } from "../errors.ts"
import {
  checkedFiles,
  checkedSnapshot,
  migrationsDir,
  readMigrationFiles,
  writeSnapshot,
  writeSum,
} from "../migration-files.ts"
import type { Output } from "../output.ts"
import { failsOnWarning, findingsOf, planOptions, printFindings } from "./live.ts"
import { askRenames, openRenames, renamesOf } from "./renames.ts"

const NAME = /^[a-z0-9_]+$/

/**
 * `sumak migrate generate --name <name>`: compare the newest snapshot with the schema and write
 * the difference as migration files, the snapshot after them and `sumak.sum`. It opens no database.
 */
export async function generateMigration(ctx: Context, flags: Flags): Promise<void> {
  const { desired, dialect, offline: db, out } = ctx
  const { name } = flags
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      "migrate generate needs --name <name> of a-z, 0-9 and _, for example --name add_posts",
    )
  }
  const dir = migrationsDir(ctx)
  const files = await checkedFiles(await readMigrationFiles(dir), dialect)
  const newest = await checkedSnapshot(dir, dialect, files)

  const before = newest?.schema ?? {}
  let renames = renamesOf(ctx, flags)
  const open = openRenames(ctx, before, renames)
  if (open !== undefined) renames = await askRenames(ctx, open, renames)
  const plan = planMigration(db, before, desired, planOptions(ctx, renames))
  if (plan.steps.length === 0) {
    out.data("no changes\n")
    return
  }
  if (plan.hasDestructiveSteps && flags["allow-destructive"] !== true) {
    const list = plan.steps.filter((_, i) => isDestructive(plan.nodes[i]!)).map((s) => s.sql)
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `the migration has destructive statements; nothing was written. Pass --allow-destructive to write them:\n${list.map((s) => `  - ${s}`).join("\n")}`,
    )
  }
  const findings = findingsOf(plan, db.dialect)
  printFindings(out, findings)
  if (failsOnWarning(flags, findings)) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      "the migration has a warning, and --fail-on warning is given; nothing was written",
    )
  }

  let id = [...files.map((f) => f.id), newest?.id ?? ""].reduce((a, b) => (a > b ? a : b), "")
  const now = idOf(new Date())
  const written: { name: string; text: string }[] = []
  for (const group of stepGroups(plan)) {
    id = written.length === 0 && now > id ? now : idAfter(id)
    written.push({ name: `${id}_${name}.sql`, text: fileText(group) })
  }
  await writeMigration(out, dir, {
    dialect,
    id,
    parent: newest?.id ?? null,
    files: written,
    schema: serializeSchema(desired, db.dialect),
    others: files,
  })
}

/** Write the files, the snapshot after them and `sumak.sum` over them and `others`. */
export async function writeMigration(
  out: Output,
  dir: string,
  migration: Omit<SnapshotFile, "version" | "files"> & {
    readonly files: readonly { readonly name: string; readonly text: string }[]
    readonly others: readonly { readonly name: string; readonly checksum: string }[]
  },
): Promise<void> {
  const { others, files, ...snapshot } = migration
  const written = await Promise.all(
    files.map(async ({ name, text }) => ({ name, checksum: await checksumOf(text) })),
  )
  await mkdir(dir, { recursive: true })
  for (const file of files) await writeFile(resolve(dir, file.name), file.text, "utf8")
  await writeSnapshot(
    dir,
    snapshotFile({
      ...snapshot,
      files: Object.fromEntries(written.map((f) => [f.name, f.checksum])),
    }),
  )
  await writeSum(dir, [...others, ...written])
  for (const file of files) out.note(`wrote ${resolve(dir, file.name)}`)
}

/** The whole of `plan`, made from an empty schema, as one file; `replaces` are the ids it stands for. */
export function baselineText(plan: MigrationPlan, replaces: readonly string[] = []): string {
  const mode = plan.modes?.includes("none") ? "none" : "shared"
  return fileText({ mode, steps: plan.steps, nodes: plan.nodes }, [
    BASELINE,
    ...(replaces.length === 0 ? [] : [`${REPLACES} ${replaces.join(" ")}`]),
  ])
}

export function fileText(group: StepGroup, marks: readonly string[] = []): string {
  const headers = [
    ...marks,
    ...(group.mode === "none" ? [NO_TRANSACTION] : []),
    ...(group.nodes.some(isRebuild) ? [REBUILD] : []),
    ...group.nodes.flatMap((n) =>
      n.type === "rebuild_copy"
        ? (n.droppedKeys ?? []).map((k) => dropsForeignKey(n.from.name, k.columns, k.table))
        : [],
    ),
  ]
  const statements = group.steps.map(({ sql, params }, i) => {
    if (params.length > 0) {
      throw new InvalidMigrationPlanError(
        `a migration file has no parameters, and this statement binds a value; write the value into the SQL text: ${cutSql(sql)}`,
      )
    }
    if (sql.split("\n").some((line) => line.startsWith("-- sumak:"))) {
      throw new InvalidMigrationPlanError(
        `a statement cannot have a line that starts with "-- sumak:" in a migration file: ${cutSql(sql)}`,
      )
    }
    const text = sql.trimEnd().replace(/;$/, "")
    const end = /--[^\n]*$/.test(text) ? "\n;" : ";"
    return `${isDestructive(group.nodes[i]!) ? DESTRUCTIVE : STATEMENT}\n${text}${end}\n`
  })
  return [...headers.map((h) => `${h}\n`), ...statements].join("")
}

export const idOf = (date: Date): string => date.toISOString().replaceAll(/\D/g, "").slice(0, 14)

/** One second after `id`; a hand-made id that is no time gets the next number. */
function idAfter(id: string): string {
  const [, y, mo, d, h, mi, s] = /^(....)(..)(..)(..)(..)(..)$/.exec(id)!.map(Number)
  const next = new Date(Date.UTC(y!, mo! - 1, d, h, mi, s! + 1))
  const time = Number.isNaN(next.getTime()) ? "" : idOf(next)
  return time > id ? time : String(BigInt(id) + 1n).padStart(14, "0")
}
