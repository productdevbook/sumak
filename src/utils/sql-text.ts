import type { SQLDialect } from "../types.ts"

function endOf(text: string, end: string, from: number): number {
  const found = text.indexOf(end, from)
  return found === -1 ? text.length : found + end.length
}

/** The end of the comment that begins at `at`; `undefined` when none does. */
export function skipComment(text: string, at: number, dialect?: SQLDialect): number | undefined {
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
export function skipQuoted(text: string, at: number, dialect?: SQLDialect): number | undefined {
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

/** A word, a number, a quoted piece or one sign of a SQL text; comments are none. */
export interface SqlToken {
  readonly text: string
  readonly at: number
  readonly end: number
  readonly quoted: boolean
}

const WORD = /[\w$@#\u0080-\uffff]+/y

export function sqlTokens(text: string, dialect?: SQLDialect, from = 0): SqlToken[] {
  const out: SqlToken[] = []
  for (let i = from; i < text.length;) {
    if (/\s/.test(text[i]!)) {
      i++
      continue
    }
    const comment = skipComment(text, i, dialect)
    if (comment !== undefined) {
      i = comment
      continue
    }
    const quoted = skipQuoted(text, i, dialect)
    WORD.lastIndex = i
    const end = quoted ?? i + (WORD.exec(text)?.[0].length ?? 1)
    out.push({ text: text.slice(i, end), at: i, end, quoted: quoted !== undefined })
    i = end
  }
  return out
}

/** The word at `at` in upper case, or the sign; empty for a quoted token and past the end. */
export function wordAt(tokens: readonly SqlToken[], at: number): string {
  const token = tokens[at]
  return token === undefined || token.quoted ? "" : token.text.toUpperCase()
}

const NO_BLOCK = /^(?:TRAN|TRANSACTION|DISTRIBUTED|DIALOG|CONVERSATION)$/
const NOT_OF_A_BLOCK = /^(?:IF|WHILE|LOOP|REPEAT|FOR)$/

/** How much deeper in `BEGIN … END` and `CASE … END` the text is after the token. */
export function blockStep(
  tokens: readonly SqlToken[],
  at: number,
  dialect?: SQLDialect,
): -1 | 0 | 1 {
  if (wordAt(tokens, at - 1) === ".") return 0
  const next = wordAt(tokens, at + 1)
  switch (wordAt(tokens, at)) {
    case "CASE":
      return wordAt(tokens, at - 1) === "END" ? 0 : 1
    case "BEGIN":
      // Any other BEGIN outside a dollar quote is a name there, of a parameter or a column.
      if (dialect === "pg") return next === "ATOMIC" ? 1 : 0
      return NO_BLOCK.test(next) ? 0 : 1
    case "END":
      if (dialect === "mssql") return next === "CONVERSATION" ? 0 : -1
      return NOT_OF_A_BLOCK.test(next) ? 0 : -1
    default:
      return 0
  }
}

const ROUTINE =
  /^(?:CREATE|ALTER) (?:OR (?:REPLACE|ALTER) )?(?:DEFINER = .+? )?(?:SQL SECURITY \w+ )?(?:TEMP |TEMPORARY |AGGREGATE )?(?:PROC|PROCEDURE|TRIGGER|FUNCTION|EVENT) /

/** Whether the statement that begins at a token makes something whose body has statements of its own. */
export function startsRoutine(tokens: readonly SqlToken[], from: number): boolean {
  const words: string[] = []
  for (let i = from; i < Math.min(from + 16, tokens.length); i++) {
    words.push(tokens[i]!.quoted ? "x" : wordAt(tokens, i))
  }
  return ROUTINE.test(`${words.join(" ")} `)
}
