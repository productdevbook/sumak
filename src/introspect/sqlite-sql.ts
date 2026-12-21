const IDENTIFIER = /^\s*(?:"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[([^\]]*)\]|([^\s(,"`[]+))/

function readIdentifier(text: string): { name: string; rest: string } | undefined {
  const m = IDENTIFIER.exec(text)
  if (m === null) return undefined
  const name = m[1]?.replaceAll('""', '"') ?? m[2]?.replaceAll("``", "`") ?? m[3] ?? m[4] ?? ""
  return { name, rest: text.slice(m[0].length) }
}

/** The index after the string, quoted name or comment that starts at `i`, or `i` when none does. */
function skipQuoted(text: string, i: number): number {
  const ch = text[i]!
  if (ch === "[") {
    const end = text.indexOf("]", i)
    return end === -1 ? text.length : end + 1
  }
  if (ch === "-" && text[i + 1] === "-") {
    const end = text.indexOf("\n", i)
    return end === -1 ? text.length : end + 1
  }
  if (ch === "/" && text[i + 1] === "*") {
    const end = text.indexOf("*/", i + 2)
    return end === -1 ? text.length : end + 2
  }
  if (ch !== "'" && ch !== '"' && ch !== "`") return i
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] !== ch) continue
    if (text[j + 1] === ch) j++
    else return j + 1
  }
  return text.length
}

function withoutComments(text: string): string {
  let out = ""
  for (let i = 0; i < text.length;) {
    const next = skipQuoted(text, i)
    if (next === i) out += text[i++]
    else {
      out += text[i] === "-" || text[i] === "/" ? " " : text.slice(i, next)
      i = next
    }
  }
  return out
}

/** Calls `visit` for each character outside quotes and parentheses until it returns `true`. */
function scanTop(text: string, visit: (i: number) => boolean | void): void {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const next = skipQuoted(text, i)
    if (next > i) {
      i = next - 1
      continue
    }
    if (depth === 0 && visit(i) === true) return
    if (text[i] === "(") depth++
    else if (text[i] === ")") depth--
  }
}

function group(text: string): { inner: string; rest: string } | undefined {
  let open = -1
  let close = -1
  scanTop(text, (i) => {
    if (open === -1 && text[i] === "(") open = i
    else if (open !== -1) {
      close = i - 1
      return true
    }
  })
  if (open === -1) return undefined
  if (close === -1) close = text.lastIndexOf(")")
  return { inner: text.slice(open + 1, close), rest: text.slice(close + 1) }
}

function splitCommas(text: string): string[] {
  const parts: string[] = []
  let from = 0
  scanTop(text, (i) => {
    if (text[i] !== ",") return
    parts.push(text.slice(from, i).trim())
    from = i + 1
  })
  parts.push(text.slice(from).trim())
  return parts
}

function withoutParens(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith("(")) return trimmed
  const g = group(trimmed)
  return g !== undefined && g.rest.trim() === "" ? withoutParens(g.inner) : trimmed
}

/** The expression of a generated column, read from the CREATE TABLE text: no pragma reports it. */
export function generatedExpression(createTable: string, column: string): string | undefined {
  const body = group(withoutComments(createTable))
  if (body === undefined) return undefined
  for (const part of splitCommas(body.inner)) {
    const head = readIdentifier(part)
    if (head === undefined || head.name.toLowerCase() !== column.toLowerCase()) continue
    let at = -1
    scanTop(head.rest, (i) => {
      if (/^\sAS\s*\(/i.test(head.rest.slice(i, i + 40))) {
        at = i
        return true
      }
    })
    if (at === -1) return undefined
    const found = group(head.rest.slice(at))
    return found === undefined ? undefined : withoutParens(found.inner)
  }
  return undefined
}

export interface IndexTerm {
  /** The term without COLLATE, ASC and DESC, and without the parentheses around it. */
  readonly expression: string
  readonly collate?: string
  readonly desc: boolean
}

/** The terms and the WHERE of a CREATE INDEX text. */
export function indexTerms(createIndex: string): { terms: IndexTerm[]; where?: string } {
  const g = group(withoutComments(createIndex))
  if (g === undefined) return { terms: [] }
  const where = /^\s*WHERE\b\s*([\s\S]+)$/i.exec(g.rest)?.[1]
  return {
    terms: splitCommas(g.inner).map((term): IndexTerm => {
      const desc = /\s+DESC$/i.test(term)
      const bare = term.replace(/\s+(?:ASC|DESC)$/i, "")
      const collated = /\s+COLLATE\s+("(?:[^"]|"")*"|\w+)$/i.exec(bare)
      if (collated === null) return { expression: withoutParens(bare), desc }
      return {
        expression: withoutParens(bare.slice(0, collated.index)),
        collate: readIdentifier(collated[1]!)!.name,
        desc,
      }
    }),
    ...(where === undefined ? {} : { where: where.trim() }),
  }
}

/** The text without quotes around names, letter case, comments and spaces, but with its string literals. */
function canonical(text: string): string {
  let out = ""
  for (let i = 0; i < text.length;) {
    const next = skipQuoted(text, i)
    const ch = text[i]!
    if (next > i) {
      if (ch === "'") out += text.slice(i, next)
      else if (ch === "-" || ch === "/") out += " "
      else out += readIdentifier(text.slice(i, next))!.name.toLowerCase()
      i = next
    } else {
      out += ch.toLowerCase()
      i++
    }
  }
  return out
    .split(/('(?:[^']|'')*')/)
    .map((part, i) =>
      i % 2 === 1 ? part : part.replace(/\s+/g, " ").replace(/ ?([^\w ]) ?/g, "$1"),
    )
    .join("")
    .trim()
}

/** Equal for two expression texts that differ only in quotes around names, case, spaces and outer parentheses. */
export function expressionSignature(text: string): string {
  return canonical(withoutParens(text))
}

/** Equal for two CREATE INDEX texts that make the same index, however they are quoted and spaced. */
export function indexSignature(createIndex: string): string {
  const { terms, where } = indexTerms(createIndex)
  return JSON.stringify([
    /^\s*CREATE\s+UNIQUE\b/i.test(createIndex),
    terms.map((t) => [expressionSignature(t.expression), t.collate?.toLowerCase() ?? "", t.desc]),
    where === undefined ? "" : expressionSignature(where),
  ])
}

export interface NamedKey {
  readonly name: string
  readonly kind: "p" | "u" | "f"
  readonly columns: readonly string[]
}

const NAMED =
  /^CONSTRAINT\s+("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|\w+)\s+(UNIQUE|PRIMARY\s+KEY|FOREIGN\s+KEY|REFERENCES)\b/i

/** The keys of a CREATE TABLE text that carry a CONSTRAINT name: no pragma reports the names. */
export function namedKeys(createTable: string): NamedKey[] {
  const body = group(withoutComments(createTable))
  if (body === undefined) return []
  const out: NamedKey[] = []
  for (const part of splitCommas(body.inner)) {
    const column = /^(?:CONSTRAINT|UNIQUE|PRIMARY|FOREIGN|CHECK)\b/i.test(part)
      ? undefined
      : readIdentifier(part)?.name
    scanTop(part, (i) => {
      if (i > 0 && /\w/.test(part[i - 1]!)) return
      const m = NAMED.exec(part.slice(i))
      if (m === null) return
      const word = m[2]!.toUpperCase()
      out.push({
        name: readIdentifier(m[1]!)!.name,
        kind: word === "UNIQUE" ? "u" : word.startsWith("PRIMARY") ? "p" : "f",
        columns:
          column !== undefined
            ? [column]
            : splitCommas(group(part.slice(i + m[0].length))?.inner ?? "").map(
                (c) => readIdentifier(c)?.name ?? c,
              ),
      })
    })
  }
  return out
}
