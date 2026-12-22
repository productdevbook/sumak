import type { SQLDialect } from "../types.ts"
import { quote } from "../utils/quote.ts"
import { MigrationChecksumError, MigrationFileError } from "./file-errors.ts"
import { normalizeText, parseMigrationSql, REPLACES } from "./split-sql.ts"
import type { ParsedSql } from "./split-sql.ts"

export const SUM_FILE = "sumak.sum"
const SUM_HEADER = "sumak.sum 1"
const FILE_NAME = /^(\d{14})_([a-z0-9_]+)\.sql$/
const SUM_LINE = /^(\S+) (sha256:[0-9a-f]{64})$/

/** A file of the `migrations` directory, as `readMigrationFiles()` of `sumak/cli` returns it. */
export interface MigrationFile {
  /** `20261218143000_add_posts.sql`, or `sumak.sum`. */
  readonly name: string
  readonly sql: string
}

export interface ParsedFile extends ParsedSql {
  readonly id: string
  readonly name: string
  readonly checksum: string
}

/** `sha256:` and 64 hex digits of the text without a BOM and with LF. */
export async function checksumOf(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(normalizeText(text))
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return `sha256:${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`
}

/** What the history keeps of a file that stopped: the text up to the end of statement `count`. */
export function prefixChecksum(file: ParsedFile, count: number): Promise<string> {
  const end = count === 0 ? file.begin : (file.statements[count - 1]?.end ?? file.text.length)
  return checksumOf(file.text.slice(0, end).trimEnd())
}

/** The ids a squashed file stands for, its own among them; empty for any other file. */
export const replacedIds = (file: Pick<ParsedFile, "headers">): string[] =>
  file.headers.flatMap((h) =>
    h.startsWith(REPLACES) ? h.slice(REPLACES.length + 1).split(" ") : [],
  )

/** The name `migrate baseline` and `migrate squash` give their file. */
export const baselineName = (id: string): string => `${id}_baseline.sql`

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

/** The migrations of `files` in id order; throws {@link MigrationFileError} on a name it cannot use. */
export async function parseFiles(
  files: readonly MigrationFile[],
  dialect?: SQLDialect,
): Promise<ParsedFile[]> {
  const out: ParsedFile[] = []
  const seen = new Map<string, string>()
  for (const { name, sql } of files.filter((f) => f.name !== SUM_FILE).sort(byName)) {
    const id = FILE_NAME.exec(name)?.[1]
    if (id === undefined) {
      throw new MigrationFileError(
        "a migration file is named <14 digits>_<name>.sql, with a-z, 0-9 and _ in the name",
        name,
      )
    }
    const other = seen.get(id)
    if (other !== undefined) {
      throw new MigrationFileError(`has the same id as ${other}`, name)
    }
    seen.set(id, name)
    out.push({
      ...parseMigrationSql(sql, name, dialect),
      id,
      name,
      checksum: await checksumOf(sql),
    })
  }
  for (const file of out) {
    const kept = replacedIds(file).find((id) => id !== file.id && seen.has(id))
    if (kept !== undefined) {
      throw new MigrationFileError(`replaces ${seen.get(kept)}, which is still there`, file.name)
    }
  }
  return out
}

/** The text of `sumak.sum` for these files. */
export async function sumText(
  files: readonly { name: string; checksum: string }[],
): Promise<string> {
  const lines = [...files]
    .sort(byName)
    .map((f) => `${f.name} ${f.checksum}\n`)
    .join("")
  return `${SUM_HEADER}\ndir ${await checksumOf(lines)}\n${lines}`
}

/** What differs between `files` and the text of `sumak.sum`, in name order. */
export async function sumErrors(
  files: readonly ParsedFile[],
  sum: string,
): Promise<MigrationChecksumError[]> {
  const [header, dir, ...lines] = normalizeText(sum).trimEnd().split("\n")
  if (header !== SUM_HEADER || !dir?.startsWith("dir ")) {
    throw new MigrationFileError(
      `does not start with "${SUM_HEADER}" and a dir line; run sumak migrate hash`,
      SUM_FILE,
    )
  }
  const written = new Map<string, string>()
  for (const line of lines) {
    const [, name, checksum] = SUM_LINE.exec(line) ?? []
    if (name === undefined || checksum === undefined) {
      throw new MigrationFileError(
        `cannot read the line ${quote(line)}; run sumak migrate hash`,
        SUM_FILE,
      )
    }
    written.set(name, checksum)
  }
  const found = new Map(files.map((f) => [f.name, f.checksum]))
  const names = [...new Set([...written.keys(), ...found.keys()])].sort()
  const errors = names
    .filter((name) => written.get(name) !== found.get(name))
    .map(
      (name) =>
        new MigrationChecksumError(name, `differs from ${SUM_FILE}; run sumak migrate hash`),
    )
  if (errors.length > 0) return errors
  const same = dir === `dir ${await checksumOf(lines.map((l) => `${l}\n`).join(""))}`
  return same
    ? []
    : [
        new MigrationChecksumError(
          SUM_FILE,
          "has a dir line for other files; run sumak migrate hash",
        ),
      ]
}
