import { SqlFileProblem } from "./problem.ts"
import type { Span } from "./problem.ts"

export type TokenKind =
  | "word"
  | "quoted"
  | "string"
  | "number"
  | "param"
  | "placeholder"
  | "comment"
  | "punct"

export interface Token extends Span {
  readonly kind: TokenKind
  /** The text of the token; of a quoted identifier and of a parameter, the name in it. */
  readonly value: string
}

/** What a dialect's text looks like, as far as finding `:name` in it goes. */
export interface LexRules {
  /** The characters that open a quoted identifier; `[` closes with `]`. */
  readonly identifierQuotes: readonly string[]
  readonly stringQuotes: readonly string[]
  /** Where a backslash escapes: in `E'...'` only, or in every string. */
  readonly backslash: "e-strings" | "always" | "never"
  readonly dollarQuotes: boolean
  readonly hashComments: boolean
  readonly nestedComments: boolean
  /** `a[1:n]` is a slice, not the parameter `:n`. */
  readonly arraySlices: boolean
  /** A placeholder written by hand, as a sticky pattern. */
  readonly placeholder: RegExp
  /** Characters that quote an identifier after `AS` and a string anywhere else. */
  readonly aliasQuotes?: readonly string[]
  /** `a--1` is a subtraction: `--` opens a comment only before white space. */
  readonly spacedDashes?: boolean
  /** A comment whose text the server runs, as a sticky pattern. */
  readonly executableComment?: RegExp
}

const WORD = /[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*/y
const NUMBER = /(?:\d[\w]*(?:\.\d*)?|\.\d+)(?:(?<=[eE])[+-]\d+)?/y
const PARAM = /:([A-Za-z_]\w*)/y
const SPACED_DASHES = /--(?=\s|$)/y
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/y

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at
  return pattern.exec(text)
}

function closing(open: string): string {
  return open === "[" ? "]" : open
}

function unterminated(what: string, start: number): SqlFileProblem {
  return new SqlFileProblem(`unterminated ${what}`, { start, end: start + 1 })
}

function quotedEnd(text: string, start: number, backslash: boolean, what: string): number {
  const close = closing(text[start]!)
  for (let at = start + 1; at < text.length; at++) {
    if (backslash && text[at] === "\\") at++
    else if (text[at] === close) {
      if (text[at + 1] !== close) return at + 1
      at++
    }
  }
  throw unterminated(what, start)
}

function commentEnd(text: string, start: number, nested: boolean): number {
  let depth = 1
  for (let at = start + 2; at < text.length; at++) {
    if (text.startsWith("*/", at)) {
      if (--depth === 0) return at + 2
      at++
    } else if (nested && text.startsWith("/*", at)) {
      depth++
      at++
    }
  }
  throw unterminated("comment", start)
}

const lastCode = (tokens: readonly Token[]): Token | undefined =>
  tokens.findLast((token) => token.kind !== "comment")

export const isAs = (token: Token | undefined): boolean =>
  token?.kind === "word" && token.value.toUpperCase() === "AS"

/** The tokens of a SQL file, comments included. */
export function tokenize(text: string, rules: LexRules): Token[] {
  const tokens: Token[] = []
  let at = 0
  let brackets = 0
  let escapeString: Token | undefined
  const push = (kind: TokenKind, end: number, value = text.slice(at, end)): void => {
    tokens.push({ kind, start: at, end, value })
    at = end
  }
  const inSlice = (): boolean => {
    const before = tokens.at(-1)
    return (
      rules.arraySlices &&
      brackets > 0 &&
      before !== undefined &&
      before.end === at &&
      (before.kind === "word" ||
        before.kind === "quoted" ||
        before.kind === "number" ||
        before.kind === "param" ||
        before.value === ")" ||
        before.value === "]")
    )
  }
  while (at < text.length) {
    const char = text[at]!
    if (/\s/.test(char)) {
      at++
      continue
    }
    if (char === "\u0000") {
      throw new SqlFileProblem("a NUL character is not allowed", { start: at, end: at + 1 })
    }
    const dashes =
      rules.spacedDashes === true
        ? matchAt(SPACED_DASHES, text, at) !== null
        : text.startsWith("--", at)
    if (dashes || (rules.hashComments && char === "#")) {
      const length = text.slice(at).search(/[\r\n]/)
      push("comment", length === -1 ? text.length : at + length)
      continue
    }
    if (text.startsWith("/*", at)) {
      if (rules.executableComment !== undefined && matchAt(rules.executableComment, text, at)) {
        throw new SqlFileProblem("the server runs the text of this comment; write it as SQL", {
          start: at,
          end: at + 2,
        })
      }
      push("comment", commentEnd(text, at, rules.nestedComments))
      continue
    }
    if (
      rules.identifierQuotes.includes(char) ||
      (rules.aliasQuotes?.includes(char) === true && isAs(lastCode(tokens)))
    ) {
      const close = closing(char)
      const end = quotedEnd(text, at, false, "quoted identifier")
      push("quoted", end, text.slice(at + 1, end - 1).replaceAll(close + close, close))
      continue
    }
    if (rules.stringQuotes.includes(char)) {
      const before = lastCode(tokens)
      // A string after a line break goes on with the one before it, escapes included.
      const continues =
        escapeString !== undefined &&
        before === escapeString &&
        /[\r\n]/.test(text.slice(before.end, at))
      const escapes =
        rules.backslash === "always" ||
        (rules.backslash === "e-strings" &&
          (continues ||
            (before?.kind === "word" && before.end === at && /^e$/i.test(before.value))))
      push("string", quotedEnd(text, at, escapes, "string"))
      escapeString = escapes ? tokens.at(-1) : undefined
      continue
    }
    const tag = rules.dollarQuotes ? matchAt(DOLLAR_TAG, text, at)?.[0] : undefined
    if (tag !== undefined) {
      const close = text.indexOf(tag, at + tag.length)
      if (close === -1) throw unterminated("dollar-quoted string", at)
      push("string", close + tag.length)
      continue
    }
    const placeholder = matchAt(rules.placeholder, text, at)?.[0]
    if (placeholder !== undefined) {
      push("placeholder", at + placeholder.length)
      continue
    }
    const word = matchAt(WORD, text, at)?.[0]
    if (word !== undefined) {
      push("word", at + word.length)
      continue
    }
    const number = matchAt(NUMBER, text, at)?.[0]
    if (number !== undefined) {
      push("number", at + number.length)
      continue
    }
    if (text.startsWith("::", at) || text.startsWith(":=", at)) {
      push("punct", at + 2)
      continue
    }
    const param = char === ":" && !inSlice() ? matchAt(PARAM, text, at) : null
    if (param !== null) {
      push("param", at + param[0].length, param[1]!)
      continue
    }
    if (char === "[") brackets++
    else if (char === "]") brackets = Math.max(0, brackets - 1)
    push("punct", at + 1)
  }
  return tokens
}
