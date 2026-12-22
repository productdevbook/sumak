import type { ParsedFile } from "./parse.ts"
import { isMarked } from "./parse.ts"
import type { Span } from "./problem.ts"
import type { Token } from "./tokenize.ts"

/** One item of the statement's own select list or RETURNING list. */
interface OutputItem {
  readonly star: boolean
  /** The token after `AS`. */
  readonly alias: Token | undefined
  readonly last: Token
}

export interface Outline {
  readonly items: readonly OutputItem[]
  /** Sort keys that are one name and nothing else. */
  readonly orderBy: readonly Token[]
  readonly groupBy: readonly Token[]
}

/** Where a result column is in the file. */
export interface ColumnPlace {
  readonly span: Span
  /** The name in the file is the output name: written after `AS`, letter for letter. */
  readonly alias: boolean
}

const MAIN = new Set(["SELECT", "VALUES", "INSERT", "UPDATE", "DELETE", "MERGE"])
const AFTER_LIST = new Set([
  "FROM",
  "INTO",
  "WHERE",
  "GROUP",
  "HAVING",
  "WINDOW",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "FOR",
])

const OPEN = new Set(["(", "["])
const CLOSE = new Set([")", "]"])

interface Leveled {
  readonly token: Token
  readonly depth: number
  /** The keyword this could be, in upper case. */
  readonly word: string
}

function levels(tokens: readonly Token[]): Leveled[] {
  let depth = 0
  return tokens.map((token) => {
    const punct = token.kind === "punct"
    if (punct && CLOSE.has(token.value)) depth--
    const leveled = {
      token,
      depth,
      word: token.kind === "word" ? token.value.toUpperCase() : "",
    }
    if (punct && OPEN.has(token.value)) depth++
    return leveled
  })
}

function split(list: readonly Leveled[], depth: number): Leveled[][] {
  const groups: Leveled[][] = [[]]
  for (const entry of list) {
    if (entry.depth === depth && entry.token.value === "," && entry.token.kind === "punct") {
      groups.push([])
    } else groups.at(-1)!.push(entry)
  }
  return groups.filter((group) => group.length > 0)
}

function until(list: readonly Leveled[], depth: number, stop: (at: number) => boolean): Leveled[] {
  const end = list.findIndex(
    (entry, i) => entry.depth < depth || (entry.depth === depth && stop(i)),
  )
  return end === -1 ? [...list] : list.slice(0, end)
}

function endsList(list: readonly Leveled[]): (at: number) => boolean {
  return (at) => {
    const { word } = list[at]!
    if (!AFTER_LIST.has(word)) return false
    const before = list[at - 1]?.word
    return !(word === "FROM" && before === "DISTINCT") && !(word === "GROUP" && before === "WITHIN")
  }
}

function afterParens(list: readonly Leveled[], depth: number): Leveled[] {
  if (list[0]?.token.value !== "(") return [...list]
  const close = list.findIndex(
    (entry, i) => i > 0 && entry.depth === depth && entry.token.value === ")",
  )
  return list.slice(close + 1)
}

function selectList(after: readonly Leveled[], depth: number): Leveled[] {
  let list: readonly Leveled[] = after
  if (list[0]?.word === "ALL") list = list.slice(1)
  else if (list[0]?.word === "DISTINCT") {
    list = list.slice(1)
    if (list[0]?.word === "ON") list = afterParens(list.slice(1), depth)
  }
  return until(list, depth, endsList(list))
}

function returningList(after: readonly Leveled[], depth: number): Leveled[] {
  const at = after.findLastIndex((entry) => entry.depth === depth && entry.word === "RETURNING")
  if (at === -1) return []
  const list = after.slice(at + 1)
  return until(
    list[0]?.word === "WITH" ? afterParens(list.slice(1), depth) : list,
    depth,
    () => false,
  )
}

function itemOf(group: readonly Leveled[]): OutputItem {
  const last = group.at(-1)!.token
  const named = last.kind === "word" || last.kind === "quoted"
  return {
    star: last.kind === "punct" && last.value === "*",
    alias: named && group.at(-2)?.word === "AS" ? last : undefined,
    last,
  }
}

const SORT_WORDS = new Set(["ASC", "DESC", "NULLS", "FIRST", "LAST"])

function keysOf(after: readonly Leveled[], depth: number, clause: "ORDER" | "GROUP"): Token[] {
  const at = after.findIndex(
    (entry, i) => entry.depth === depth && entry.word === clause && after[i + 1]?.word === "BY",
  )
  if (at === -1) return []
  const list = after.slice(at + 2)
  return split(until(list, depth, endsList(list)), depth).flatMap((group) => {
    const key = group.filter((entry, i) => i === 0 || !SORT_WORDS.has(entry.word))
    const { kind } = key[0]!.token
    return key.length === 1 && (kind === "word" || kind === "quoted") ? [key[0]!.token] : []
  })
}

/** The parts of a statement that name its result columns. */
export function outlineOf(file: ParsedFile): Outline {
  const leveled = levels(file.tokens)
  const atTop = leveled.findIndex((entry) => entry.depth === 0 && MAIN.has(entry.word))
  const main = atTop === -1 ? leveled.findIndex((entry) => MAIN.has(entry.word)) : atTop
  const { depth, word } = leveled[main]!
  const after = leveled.slice(main + 1)
  if (word === "VALUES") return { items: [], orderBy: [], groupBy: [] }
  if (word !== "SELECT") {
    return {
      items: split(returningList(after, depth), depth).map(itemOf),
      orderBy: [],
      groupBy: [],
    }
  }
  return {
    items: split(selectList(after, depth), depth).map(itemOf),
    orderBy: keysOf(after, depth, "ORDER"),
    groupBy: keysOf(after, depth, "GROUP"),
  }
}

/** The name an identifier token stands for, without a `!` or `?` mark. */
export function nameOfToken(
  token: Token,
  file: ParsedFile,
  fold: (name: string) => string,
): string {
  if (token.kind !== "quoted") return fold(token.value)
  return isMarked(token, file.markers) ? token.value.slice(0, -1) : token.value
}

/** The letters of a name inside its token: no quotes, no mark. */
export function nameSpanOf(token: Token, file: ParsedFile): Span {
  if (token.kind !== "quoted") return { start: token.start, end: token.end }
  return { start: token.start + 1, end: token.end - (isMarked(token, file.markers) ? 2 : 1) }
}

/**
 * The place of each of `names`, the result columns in order. A `*` stands for as many columns as
 * are missing; between two of them only an alias tells where a column comes from.
 */
export function placeColumns(
  outline: Outline,
  names: readonly string[],
  file: ParsedFile,
  fold: (name: string) => string,
): ColumnPlace[] {
  const { items } = outline
  const verb = file.tokens[0]!
  const placeOf = (item: OutputItem | undefined, name: string): ColumnPlace => {
    if (item === undefined) return { span: { start: verb.start, end: verb.end }, alias: false }
    if (item.alias === undefined) {
      return { span: { start: item.last.start, end: item.last.end }, alias: false }
    }
    const span = nameSpanOf(item.alias, file)
    return { span, alias: file.text.slice(span.start, span.end) === name }
  }
  const first = items.findIndex((item) => item.star)
  if (first === -1) return names.map((name, i) => placeOf(items[i], name))
  const last = items.findLastIndex((item) => item.star)
  const tail = items.length - last - 1
  return names.map((name, i) => {
    if (i < first) return placeOf(items[i], name)
    const fromEnd = names.length - i
    if (fromEnd <= tail) return placeOf(items[items.length - fromEnd], name)
    const named = items
      .slice(first, last)
      .find((item) => item.alias !== undefined && nameOfToken(item.alias, file, fold) === name)
    return placeOf(named ?? items[first], name)
  })
}
