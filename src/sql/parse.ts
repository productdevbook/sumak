import { SqlFileProblem } from "./problem.ts"
import type { Span } from "./problem.ts"
import { SQL_TYPE_NAMES } from "./source.ts"
import type { SqlTypeName } from "./source.ts"
import { tokenize } from "./tokenize.ts"
import type { LexRules, Token } from "./tokenize.ts"

/** The type a header line writes, before the schema is asked what it is. */
export type WrittenType =
  | { readonly type: SqlTypeName; readonly array: boolean }
  | { readonly path: string }

/** A `-- @param` or `-- @column` line. */
export interface Declaration {
  readonly name: string
  readonly type: WrittenType
  readonly nullable: boolean
  readonly nameSpan: Span
  readonly typeSpan: Span
}

export interface FileParam {
  readonly name: string
  /** Every `name`, without its colon. */
  readonly occurrences: readonly Span[]
}

/** `AS "name!"` or `AS "name?"`. */
export interface Marker {
  readonly nullable: boolean
  readonly span: Span
}

export interface ParsedFile {
  readonly text: string
  /** The tokens of the statement: no comments, no closing semicolon. */
  readonly tokens: readonly Token[]
  readonly params: readonly FileParam[]
  readonly declaredParams: ReadonlyMap<string, Declaration>
  readonly declaredColumns: ReadonlyMap<string, Declaration>
  readonly unscoped: string | undefined
  readonly markers: ReadonlyMap<string, Marker>
}

const VERBS = new Set(["SELECT", "VALUES", "WITH", "INSERT", "UPDATE", "DELETE", "MERGE"])

const TAG = /^--\s*@(\S*)[ \t]*/
const DECLARATION = /("(?:[^"]|"")+"|\S+)[ \t]+(\S+)(?:[ \t]+(null))?\s*$/iy

function writtenType(text: string, span: Span): WrittenType {
  const array = text.endsWith("[]")
  const base = array ? text.slice(0, -2) : text
  const known = SQL_TYPE_NAMES.find((name) => name === base)
  if (known !== undefined) return { type: known, array }
  if (!array && base.includes(".")) return { path: base }
  throw new SqlFileProblem(
    `unknown type ${text}: write a table.column or one of ${SQL_TYPE_NAMES.join(", ")}, each with an optional []`,
    span,
  )
}

interface Header {
  readonly params: Map<string, Declaration>
  readonly columns: Map<string, Declaration>
  unscoped: string | undefined
}

function readTag(comment: Token, header: Header): void {
  const tag = TAG.exec(comment.value)
  if (tag === null) return
  const kind = tag[1]!
  const { start, end } = comment
  if (kind === "unscoped") {
    const reason = comment.value.slice(tag[0].length).trim()
    if (reason === "") throw new SqlFileProblem("@unscoped needs a reason after it", comment)
    if (header.unscoped !== undefined) {
      throw new SqlFileProblem("@unscoped is written twice", comment)
    }
    header.unscoped = reason
    return
  }
  if (kind !== "param" && kind !== "column") {
    throw new SqlFileProblem(
      `unknown header line @${kind}: the lines are @param, @column and @unscoped`,
      comment,
    )
  }
  DECLARATION.lastIndex = tag[0].length
  const found = DECLARATION.exec(comment.value)
  if (found === null) {
    throw new SqlFileProblem(
      `write -- @${kind} name type, with null after it when it can be null`,
      {
        start,
        end,
      },
    )
  }
  const nameStart = start + tag[0].length
  const written = found[1]!
  const typeStart =
    nameStart + written.length + /^[ \t]+/.exec(found[0].slice(written.length))![0].length
  const nameSpan = { start: nameStart, end: nameStart + written.length }
  const typeSpan = { start: typeStart, end: typeStart + found[2]!.length }
  const name =
    written.length > 1 && written.startsWith('"') && written.endsWith('"')
      ? written.slice(1, -1).replaceAll('""', '"')
      : written
  const target = kind === "param" ? header.params : header.columns
  if (target.has(name)) throw new SqlFileProblem(`@${kind} ${name} is written twice`, nameSpan)
  target.set(name, {
    name,
    type: writtenType(found[2]!, typeSpan),
    nullable: found[3] !== undefined,
    nameSpan,
    typeSpan,
  })
}

const isAs = (token: Token | undefined): boolean =>
  token?.kind === "word" && token.value.toUpperCase() === "AS"

function readMarkers(tokens: readonly Token[]): Map<string, Marker> {
  const markers = new Map<string, Marker>()
  tokens.forEach((token, i) => {
    if (token.kind !== "quoted" || token.value.length < 2 || !isAs(tokens[i - 1])) return
    const mark = token.value.at(-1)
    if (mark !== "!" && mark !== "?") return
    const name = token.value.slice(0, -1)
    const nullable = mark === "?"
    const known = markers.get(name)
    if (known !== undefined && known.nullable !== nullable) {
      throw new SqlFileProblem(`${name} is marked with both ! and ?`, token)
    }
    if (known === undefined) markers.set(name, { nullable, span: token })
  })
  return markers
}

/** Whether this quoted identifier carries the mark of one of the file's markers. */
export function isMarked(token: Token, markers: ReadonlyMap<string, Marker>): boolean {
  if (token.kind !== "quoted") return false
  const marker = markers.get(token.value.slice(0, -1))
  return marker !== undefined && token.value.at(-1) === (marker.nullable ? "?" : "!")
}

function statementOf(tokens: readonly Token[], text: string): Token[] {
  const code = tokens.filter((token) => token.kind !== "comment")
  const semicolon = code.findIndex((token) => token.kind === "punct" && token.value === ";")
  const statement = semicolon === -1 ? code : code.slice(0, semicolon)
  const verb = statement.find((token) => token.value !== "(")
  if (verb === undefined) {
    throw new SqlFileProblem("the file has no statement", {
      start: 0,
      end: Math.min(1, text.length),
    })
  }
  if (verb.kind !== "word" || !VERBS.has(verb.value.toUpperCase())) {
    throw new SqlFileProblem(
      `a SQL file holds one SELECT, VALUES, WITH, INSERT, UPDATE, DELETE or MERGE statement, not ${verb.value.toUpperCase()}`,
      verb,
    )
  }
  const second = semicolon === -1 ? undefined : code.slice(semicolon).find((t) => t.value !== ";")
  if (second !== undefined) {
    throw new SqlFileProblem("a SQL file holds one statement; a second one starts here", second)
  }
  return statement
}

/** Reads the header lines, the parameters and the markers of a SQL file. */
export function parseSqlFile(text: string, rules: LexRules): ParsedFile {
  const all = tokenize(text, rules)
  const header: Header = { params: new Map(), columns: new Map(), unscoped: undefined }
  for (const token of all) {
    if (token.kind !== "comment") break
    readTag(token, header)
  }
  const tokens = statementOf(all, text)
  const params = new Map<string, Span[]>()
  for (const token of tokens) {
    if (token.kind === "placeholder") {
      throw new SqlFileProblem(`write a parameter as :name, not ${token.value}`, token)
    }
    if (token.kind !== "param") continue
    const occurrence = { start: token.start + 1, end: token.end }
    const known = params.get(token.value)
    if (known === undefined) params.set(token.value, [occurrence])
    else known.push(occurrence)
  }
  for (const { name, nameSpan } of header.params.values()) {
    if (!params.has(name)) {
      throw new SqlFileProblem(`@param ${name}: the statement has no :${name}`, nameSpan)
    }
  }
  return {
    text,
    tokens,
    params: [...params].map(([name, occurrences]) => ({ name, occurrences })),
    declaredParams: header.params,
    declaredColumns: header.columns,
    unscoped: header.unscoped,
    markers: readMarkers(tokens),
  }
}

/** The statement as it is sent. */
export interface RenderedSql {
  readonly sql: string
  /** The parameter each placeholder stands for, in text order. */
  readonly order: readonly number[]
  /** The place in the file a place in `sql` comes from. */
  original(at: number): number
}

/**
 * Writes the statement with `placeholder` for each parameter and without the `!` and `?` marks.
 * `subscripted` says that a `[` follows, which a cast written there would take for its own.
 */
export function renderSql(
  file: ParsedFile,
  placeholder: (param: number, subscripted: boolean) => string,
): RenderedSql {
  const { text, tokens, params, markers } = file
  const indexes = new Map(params.map((param, i) => [param.name, i]))
  const pieces: { readonly at: number; readonly from: number; readonly length: number }[] = []
  const order: number[] = []
  let sql = ""
  let copied = tokens[0]!.start
  const copy = (end: number): void => {
    pieces.push({ at: sql.length, from: copied, length: end - copied })
    sql += text.slice(copied, end)
  }
  for (const [i, token] of tokens.entries()) {
    if (token.kind === "param") {
      copy(token.start)
      // `LIMIT:n` as `LIMIT$1` would be one name.
      if (/[\w$\u0080-\uFFFF]$/.test(sql)) sql += " "
      const param = indexes.get(token.value)!
      const written = placeholder(param, tokens[i + 1]?.value === "[")
      pieces.push({ at: sql.length, from: token.start, length: 0 })
      sql += written
      order.push(param)
      copied = token.end
    } else if (isMarked(token, markers)) {
      copy(token.end - 2)
      copied = token.end - 1
    }
  }
  copy(tokens.at(-1)!.end)
  return {
    sql,
    order,
    original(at) {
      const piece = pieces.findLast((p) => p.at <= at)!
      return piece.from + Math.min(at - piece.at, piece.length)
    },
  }
}

/** The token at a place of the file, or the first one after it. */
export function tokenAt(file: ParsedFile, at: number): Token {
  return file.tokens.find((token) => token.end > at) ?? file.tokens.at(-1)!
}
