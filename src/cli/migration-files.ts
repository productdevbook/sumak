import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

import { MigrationFileError } from "../migrate/file-errors.ts"
import { parseFiles, SUM_FILE, sumErrors, sumText } from "../migrate/files.ts"
import type { MigrationFile, ParsedFile } from "../migrate/files.ts"
import { newestSnapshot, parseSnapshotFile } from "../migrate/snapshot-file.ts"
import type { SnapshotFile } from "../migrate/snapshot-file.ts"
import { stableJson } from "../migrate/snapshot.ts"
import type { SQLDialect } from "../types.ts"
import type { Context } from "./context.ts"

const SNAPSHOT = ".snapshot.json"

export const migrationsDir = ({ config, io }: Pick<Context, "config" | "io">): string =>
  resolve(io.cwd, config.migrations ?? "./migrations")

const metaDir = (dir: string): string => resolve(dir, "meta")

/** The names in `dir`; a directory that does not exist has none. */
async function namesIn(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort()
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return []
    throw error
  }
}

/**
 * Read the `.sql` files and `sumak.sum` of a migrations directory for `createMigrator()` of
 * `sumak/migrate`. A directory that does not exist gives an empty list.
 *
 * ```ts
 * import { readMigrationFiles } from "sumak/cli"
 * import { createMigrator } from "sumak/migrate"
 *
 * const files = await readMigrationFiles("./migrations")
 * await createMigrator(db, { files }).up()
 * ```
 */
export async function readMigrationFiles(dir: string): Promise<MigrationFile[]> {
  const names = (await namesIn(dir)).filter((n) => n.endsWith(".sql") || n === SUM_FILE)
  return Promise.all(
    names.map(async (name) => ({ name, sql: await readFile(resolve(dir, name), "utf8") })),
  )
}

/** The files, refused when `sumak.sum` is not theirs. */
export async function checkedFiles(
  files: readonly MigrationFile[],
  dialect: SQLDialect,
): Promise<ParsedFile[]> {
  const parsed = await parseFiles(files, dialect)
  const sum = files.find((f) => f.name === SUM_FILE)?.sql
  if (sum === undefined) {
    if (parsed.length === 0) return parsed
    throw new MigrationFileError("is missing; run sumak migrate hash", SUM_FILE)
  }
  const [error] = await sumErrors(parsed, sum)
  if (error !== undefined) throw error
  return parsed
}

export async function readSnapshots(dir: string, dialect: SQLDialect): Promise<SnapshotFile[]> {
  const names = (await namesIn(metaDir(dir))).filter((n) => n.endsWith(SNAPSHOT))
  return Promise.all(
    names.map(async (name) =>
      parseSnapshotFile(name, await readFile(resolve(metaDir(dir), name), "utf8"), dialect),
    ),
  )
}

/**
 * The snapshots and the newest of them. One whose file is gone is refused: `generate` would take
 * its changes for written, and no file would ever make them.
 */
export async function checkedSnapshots(
  dir: string,
  dialect: SQLDialect,
  files: readonly ParsedFile[],
): Promise<{ readonly snapshots: readonly SnapshotFile[]; readonly newest?: SnapshotFile }> {
  const snapshots = await readSnapshots(dir, dialect)
  const newest = newestSnapshot(snapshots)
  const names = new Set(files.map((f) => f.name))
  for (const { id, files: written } of snapshots) {
    const gone = Object.keys(written).find((name) => !names.has(name))
    if (gone === undefined) continue
    throw new MigrationFileError(
      `was written with ${gone}, which is gone; restore the file, or delete this snapshot too`,
      `${id}${SNAPSHOT}`,
    )
  }
  return newest === undefined ? { snapshots } : { snapshots, newest }
}

/** The newest snapshot; see {@link checkedSnapshots}. */
export async function checkedSnapshot(
  dir: string,
  dialect: SQLDialect,
  files: readonly ParsedFile[],
): Promise<SnapshotFile | undefined> {
  return (await checkedSnapshots(dir, dialect, files)).newest
}

export async function removeSnapshot(dir: string, id: string): Promise<void> {
  await rm(resolve(metaDir(dir), `${id}${SNAPSHOT}`))
}

export async function writeSnapshot(dir: string, snapshot: SnapshotFile): Promise<void> {
  await mkdir(metaDir(dir), { recursive: true })
  await writeFile(resolve(metaDir(dir), `${snapshot.id}${SNAPSHOT}`), stableJson(snapshot), "utf8")
}

export async function writeSum(
  dir: string,
  files: readonly { name: string; checksum: string }[],
): Promise<void> {
  await writeFile(resolve(dir, SUM_FILE), await sumText(files), "utf8")
}
