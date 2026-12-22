import type { SQLDialect } from "../types.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { quote } from "../utils/quote.ts"
import { MigrationFileError } from "./file-errors.ts"

/** What {@link splitMigrationSql} finds in a migration file. */
export interface MigrationSql {
  /** The `-- sumak:…` lines before the first statement. */
  readonly headers: string[]
  /** One entry per driver call, without the `;` that ends it. */
  readonly statements: { readonly sql: string; readonly destructive: boolean }[]
}

export interface ParsedSql {
  /** The text the checksums are made of: no BOM, LF. */
  readonly text: string
  readonly headers: readonly string[]
  /** Where the first statement or its marker begins in `text`. */
  readonly begin: number
  /** `end` is where the statement ends in `text`, and what follows it can still be edited. */
  readonly statements: readonly {
    readonly sql: string
    readonly destructive: boolean
    readonly end: number
  }[]
}

export const STATEMENT = "-- sumak:statement"
export const DESTRUCTIVE = `${STATEMENT} destructive`
export const NO_TRANSACTION = "-- sumak:transaction none"
export const REBUILD = "-- sumak:rebuild"
export const BASELINE = "-- sumak:baseline"
export const REPLACES = "-- sumak:replaces"

/** The header by which a rebuild may lose a foreign key; SQLite has no name for one. */
export function dropsForeignKey(table: string, columns: readonly string[], parent: string): string {
  const quoted = (name: string): string => quoteIdentifier(name, "sqlite")
  return `-- sumak:drops foreign key ${quoted(table)} (${columns.map(quoted).join(", ")}) REFERENCES ${quoted(parent)}`
}

const QUOTED = '"(?:[^"]|"")+"'
const HEADER = new RegExp(
  `^-- sumak:(?:transaction none|rebuild|baseline|replaces \\d{14}(?: \\d{14})*|drops foreign key ${QUOTED} \\(${QUOTED}(?:, ${QUOTED})*\\) REFERENCES ${QUOTED})$`,
)

/**
 * Read a migration file: its headers and its statements. With a `-- sumak:statement` line in the
 * text the statements are what lies between those lines, so a `;` in the body of a function or a
 * trigger is safe. Without one the text is split at each `;` outside quotes, comments and
 * PostgreSQL dollar quotes; a trigger or routine with `BEGIN … END` then needs the markers.
 *
 * ```ts
 * import { splitMigrationSql } from "sumak/migrate"
 *
 * splitMigrationSql("CREATE TABLE a (n int);\nINSERT INTO a VALUES (1);")
 * // { headers: [], statements: [{ sql: "CREATE TABLE a (n int)", destructive: false }, …] }
 * ```
 *
 * A `-- sumak:` line it does not know throws {@link MigrationFileError}.
 */
export function splitMigrationSql(text: string): MigrationSql {
  const { headers, statements } = parseMigrationSql(text)
  return {
    headers: [...headers],
    statements: statements.map(({ sql, destructive }) => ({ sql, destructive })),
  }
}

/** The text without a BOM and with LF, so a Windows checkout gives the same checksum. */
export function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n")
}

/** `dialect` says how the server reads quotes and comments; without it the forms they share count. */
export function parseMigrationSql(input: string, file?: string, dialect?: SQLDialect): ParsedSql {
  const text = normalizeText(input)
  const hasSql = (sql: string): boolean => withoutComments(sql, dialect) !== ""
  const headers: string[] = []
  const markers: { start: number; body: number; destructive: boolean }[] = []
  let body = 0
  let at = 0
  for (const raw of text.split("\n")) {
    const start = at
    at += raw.length + 1
    const line = raw.trimEnd()
    if (line === STATEMENT || line === DESTRUCTIVE) {
      markers.push({ start, body: at, destructive: line === DESTRUCTIVE })
      continue
    }
    if (!line.startsWith("-- sumak:")) continue
    if (!HEADER.test(line)) throw new MigrationFileError(`unknown line ${quote(line)}`, file)
    if (hasSql(text.slice(0, start)) || markers.length > 0) {
      throw new MigrationFileError(`${quote(line)} must stand before the first statement`, file)
    }
    headers.push(line)
    body = at
  }
  if (headers.includes(NO_TRANSACTION) && headers.includes(REBUILD)) {
    throw new MigrationFileError(
      `"${REBUILD}" needs the transaction that "${NO_TRANSACTION}" turns off`,
      file,
    )
  }
  const first = markers[0]
  if (first !== undefined && hasSql(text.slice(0, first.start))) {
    throw new MigrationFileError(`SQL before the first "${STATEMENT}" line`, file)
  }
  const parts =
    first === undefined
      ? splitAtSemicolons(text, body, dialect)
      : markers.map((m, i) => {
          const end = markers[i + 1]?.start ?? text.length
          return { end, sql: text.slice(m.body, end), destructive: m.destructive }
        })
  const statements = parts
    .map((p) => ({ ...p, sql: p.sql.trim().replace(/;$/, "").trimEnd() }))
    .filter((p) => hasSql(p.sql))
  return { text, headers, begin: first?.start ?? body, statements }
}

function endOf(text: string, end: string, from: number): number {
  const found = text.indexOf(end, from)
  return found === -1 ? text.length : found + end.length
}

/** The end of the comment that begins at `at`; `undefined` when none does. */
function skipComment(text: string, at: number, dialect?: SQLDialect): number | undefined {
  const line =
    dialect === "mysql"
      ? text[at] === "#" || /^--(?:\s|$)/.test(text.slice(at, at + 3))
      : text.startsWith("--", at)
  if (line) return endOf(text, "\n", at + 1)
  if (!text.startsWith("/*", at)) return undefined
  if (dialect !== "pg" && dialect !== "mssql") return endOf(text, "*/", at + 2)
  let depth = 1
  let i = at + 2
  while (i < text.length && depth > 0) {
    const two = text.slice(i, i + 2)
    if (two === "/*") depth++
    else if (two === "*/") depth--
    i += two === "/*" || two === "*/" ? 2 : 1
  }
  return i
}

/** The end of the quote or comment that begins at `at`; `undefined` when none does. */
function skipQuoted(text: string, at: number, dialect?: SQLDialect): number | undefined {
  const comment = skipComment(text, at, dialect)
  if (comment !== undefined) return comment
  const until = (end: string, from: number): number => endOf(text, end, from)
  const ch = text[at]!
  if (ch === "$" && (dialect === undefined || dialect === "pg")) {
    if (at > 0 && /[\w$]/.test(text[at - 1]!)) return undefined
    const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(text.slice(at, at + 66))?.[0]
    return tag === undefined ? undefined : until(tag, at + tag.length)
  }
  // A bracket after a word is a PostgreSQL array, `ARRAY['a]b']`, and not a quoted name.
  if (ch === "[" && dialect !== "pg" && dialect !== "mysql")
    return /[\w\]"[]/.test(text[at - 1] ?? "") ? undefined : until("]", at + 1)
  const close = ch === "'" || ch === '"' || ch === "`" ? ch : undefined
  if (close === undefined) return undefined
  const escapes =
    dialect === "mysql"
      ? ch !== "`"
      : ch === "'" &&
        (dialect === undefined || dialect === "pg") &&
        /(?:^|[^\w$])e$/i.test(text.slice(Math.max(0, at - 2), at))
  let end = at + 1
  while (end < text.length) {
    if (escapes && text[end] === "\\") end += 2
    else if (text[end] !== close) end++
    else if (text[end + 1] === close) end += 2
    else return end + 1
  }
  return text.length
}

function splitAtSemicolons(
  text: string,
  from: number,
  dialect: SQLDialect | undefined,
): { end: number; sql: string; destructive: boolean }[] {
  const out: { end: number; sql: string; destructive: boolean }[] = []
  let start = from
  for (let i = from; i < text.length;) {
    const end = skipQuoted(text, i, dialect)
    if (end !== undefined) {
      i = end
      continue
    }
    if (text[i] === ";") {
      out.push({ end: i + 1, sql: text.slice(start, i), destructive: false })
      start = i + 1
    }
    i++
  }
  out.push({ end: text.length, sql: text.slice(start), destructive: false })
  return out
}

const MODULE = /^(?:CREATE|ALTER)\s+(?:OR\s+ALTER\s+)?(?:PROC|PROCEDURE|TRIGGER|FUNCTION)\b/i
const ENDS =
  /^(?:COMMIT|ABORT|PREPARE\s+TRANSACTION|ROLLBACK(?!(?:\s+(?:WORK|TRANSACTION))?\s+TO\b))\b/i

/** Whether the statement commits or rolls back the transaction it runs in. */
export function endsTransaction(sql: string, dialect: SQLDialect): boolean {
  let code = ""
  for (let i = 0; i < sql.length;) {
    const end = skipQuoted(sql, i, dialect)
    const comment = skipComment(sql, i, dialect) !== undefined
    code += end === undefined ? sql[i] : comment ? " " : "''"
    i = end ?? i + 1
  }
  code = code.trim()
  // T-SQL needs no semicolon between statements, so the word can stand anywhere.
  if (dialect === "mssql") return !MODULE.test(code) && /\b(?:COMMIT|ROLLBACK)\b/i.test(code)
  // The body of a SQLite trigger or a SQL function is closed by an END of its own.
  const hasBody = /^CREATE\b/i.test(code)
  return code
    .split(";")
    .map((part) => part.trim())
    .some((part) => ENDS.test(part) || (!hasBody && /^END\b/i.test(part)))
}

function withoutComments(text: string, dialect?: SQLDialect): string {
  // MySQL runs what is in `/*! … */`, and mysqldump writes whole statements that way.
  const runs = dialect === undefined || dialect === "mysql"
  let out = ""
  for (let i = 0; i < text.length;) {
    const comment =
      skipComment(text, i, dialect) !== undefined &&
      !(runs && /^\/\*M?!/.test(text.slice(i, i + 4)))
    const end = skipQuoted(text, i, dialect) ?? i + 1
    if (!comment) out += text.slice(i, end)
    i = end
  }
  return out.trim()
}
