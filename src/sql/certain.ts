import { levels, mainVerbAt } from "./outline.ts"
import type { OutputItem } from "./outline.ts"
import type { ParsedFile } from "./parse.ts"
import { isAs } from "./tokenize.ts"
import type { Token } from "./tokenize.ts"

// SQLite, MySQL and SQL Server show no query tree. What is claimed here holds for the text alone.

const upper = (token: Token | undefined): string =>
  token?.kind === "word" ? token.value.toUpperCase() : ""

const isPunct = (token: Token | undefined, value: string): boolean =>
  token?.kind === "punct" && token.value === value

/** The place after the bracket that closes the one at `open`. */
function afterBrackets(tokens: readonly Token[], open: number): number {
  let depth = 0
  for (let at = open; at < tokens.length; at++) {
    if (isPunct(tokens[at], "(")) depth++
    else if (isPunct(tokens[at], ")") && --depth === 0) return at + 1
  }
  return tokens.length
}

/** `FILTER (...)` and `OVER (...)` or `OVER name` after a call. */
function afterCall(tokens: readonly Token[], from: number): { at: number; over: boolean } {
  let at = from
  let over = false
  while (upper(tokens[at]) === "FILTER" || upper(tokens[at]) === "OVER") {
    over ||= upper(tokens[at]) === "OVER"
    at = isPunct(tokens[at + 1], "(") ? afterBrackets(tokens, at + 1) : at + 2
  }
  return { at, over }
}

function onlyAlias(rest: readonly Token[]): boolean {
  if (rest.length === 0) return true
  const named = rest.length === 1 || (rest.length === 2 && isAs(rest[0]))
  return named && ["word", "quoted", "string"].includes(rest.at(-1)!.kind)
}

const isLiteral = (token: Token | undefined): boolean =>
  token?.kind === "number" || token?.kind === "string"

const FALLS_BACK = new Set(["COALESCE", "IFNULL", "ISNULL"])

/**
 * Whether the text of a select item alone says it is never null: `count`, a literal, or
 * `coalesce` with a literal at its end. A set operation can put null in its place, and so can
 * ROLLUP in that of a grouping key.
 */
export function isCertain(item: OutputItem | undefined, file: ParsedFile): boolean {
  if (item === undefined || hasWord(file, SET_OPERATIONS)) return false
  const { tokens } = item
  const rolledUp = hasWord(file, GROUPING)
  if (isLiteral(tokens[0])) return !rolledUp && onlyAlias(tokens.slice(1))
  if (!isPunct(tokens[1], "(")) return false
  const end = afterBrackets(tokens, 1)
  const name = upper(tokens[0])
  if (name === "COUNT") return onlyAlias(tokens.slice(afterCall(tokens, end).at))
  return (
    !rolledUp &&
    FALLS_BACK.has(name) &&
    isLiteral(tokens[end - 2]) &&
    isPunct(tokens[end - 3], ",") &&
    onlyAlias(tokens.slice(end))
  )
}

/** Whether the item is one column and at most an alias. */
export function isColumn(item: OutputItem | undefined): boolean {
  if (item === undefined || item.star) return false
  let at = 0
  while (isPunct(item.tokens[at + 1], ".")) at += 2
  const name = item.tokens[at]
  return (name?.kind === "word" || name?.kind === "quoted") && onlyAlias(item.tokens.slice(at + 1))
}

export const SET_OPERATIONS: ReadonlySet<string> = new Set(["UNION", "INTERSECT", "EXCEPT"])
/** Rows of these have null in the place of a grouping key. */
export const GROUPING: ReadonlySet<string> = new Set(["ROLLUP", "CUBE", "GROUPING"])

export function hasWord(file: ParsedFile, words: ReadonlySet<string>): boolean {
  return file.tokens.some((token) => words.has(upper(token)))
}

export function countSelects(tokens: readonly Token[]): number {
  return tokens.filter((token) => upper(token) === "SELECT").length
}

const OUTER = new Set(["LEFT", "RIGHT", "FULL"])

export function hasOuterJoin({ tokens }: ParsedFile): boolean {
  // LEFT(text, 2) is a function.
  return tokens.some((token, i) => OUTER.has(upper(token)) && !isPunct(tokens[i + 1], "("))
}

/**
 * Whether some SELECT may be one group without a GROUP BY: over no rows that is still one row, in
 * which a plain column is null.
 */
export function hasImplicitGroup(
  { tokens }: ParsedFile,
  isAggregate: (name: string) => boolean,
): boolean {
  if (tokens.some((t, i) => upper(t) === "GROUP" && upper(tokens[i + 1]) === "BY")) {
    if (countSelects(tokens) < 2) return false
  }
  return tokens.some(
    (token, i) =>
      (token.kind === "word" || token.kind === "quoted") &&
      isPunct(tokens[i + 1], "(") &&
      isAggregate(token.value.toLowerCase()) &&
      !afterCall(tokens, afterBrackets(tokens, i + 1)).over,
  )
}

/** The verb of the statement itself, after its WITH clause. */
export function verbOf(file: ParsedFile): string {
  const entries = levels(file.tokens)
  return entries[mainVerbAt(entries)]?.word ?? ""
}
