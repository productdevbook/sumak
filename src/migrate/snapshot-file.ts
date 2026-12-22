import type { SQLDialect } from "../types.ts"
import { echo } from "../utils/quote.ts"
import { MigrationFileError, MigrationHistoryError } from "./file-errors.ts"
import { isSchemaSnapshot } from "./snapshot.ts"
import type { SchemaSnapshot } from "./snapshot.ts"

const VERSION = 1

/** `migrations/meta/<id>.snapshot.json`: the schema after the files of one `generate`. */
export interface SnapshotFile {
  readonly version: typeof VERSION
  readonly dialect: SQLDialect
  /** The id of the last file of its group. */
  readonly id: string
  /** The snapshot it was made from; null for the first. */
  readonly parent: string | null
  /** The checksums the files were written with. */
  readonly files: Readonly<Record<string, string>>
  readonly schema: SchemaSnapshot
}

export function snapshotFile(content: Omit<SnapshotFile, "version">): SnapshotFile {
  return { version: VERSION, ...content }
}

/** Read a snapshot; another dialect or a version this release does not know throws. */
export function parseSnapshotFile(name: string, text: string, dialect: SQLDialect): SnapshotFile {
  let value: Partial<Record<keyof SnapshotFile, unknown>>
  try {
    value = JSON.parse(text) ?? {}
  } catch (cause) {
    throw new MigrationFileError("is not JSON", name, { cause })
  }
  if (value.version !== VERSION) {
    throw new MigrationFileError(
      `has version ${echo(value.version)}, this release of sumak reads version ${VERSION}`,
      name,
    )
  }
  if (value.dialect !== dialect) {
    throw new MigrationFileError(
      `is a snapshot for ${echo(value.dialect)}, the schema is for ${dialect}`,
      name,
    )
  }
  const { id, parent, files, schema } = value
  if (
    typeof id !== "string" ||
    (parent !== null && typeof parent !== "string") ||
    typeof files !== "object" ||
    files === null ||
    !isSchemaSnapshot(schema)
  ) {
    throw new MigrationFileError("lacks id, parent, files or schema", name)
  }
  return value as SnapshotFile
}

const lastFile = (s: SnapshotFile): string => Object.keys(s.files).sort().at(-1) ?? s.id

/** The snapshot no other one follows; throws when two follow the same one. */
export function newestSnapshot(snapshots: readonly SnapshotFile[]): SnapshotFile | undefined {
  const byId = new Map(snapshots.map((s) => [s.id, s]))
  const children = new Map<string | null, SnapshotFile>()
  for (const snapshot of [...snapshots].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const { parent } = snapshot
    const other = children.get(parent)
    if (other !== undefined) {
      const parentFile = parent === null ? undefined : byId.get(parent)
      const followed = parentFile === undefined ? (parent ?? "no migration") : lastFile(parentFile)
      throw new MigrationHistoryError(
        `migrations ${lastFile(other)} and ${lastFile(snapshot)} both follow ${followed}; delete one and generate it again`,
      )
    }
    if (parent !== null && !byId.has(parent)) {
      throw new MigrationFileError(
        `follows ${parent}, which has no snapshot`,
        `${snapshot.id}.snapshot.json`,
      )
    }
    children.set(parent, snapshot)
  }
  return snapshots.find((s) => !children.has(s.id))
}
