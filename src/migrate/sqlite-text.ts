/** `text` with every literal, comment and everything inside parentheses blanked, at the same length. */
export function outline(text: string): string {
  let depth = 0
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const comment = text.startsWith("--", i) ? "\n" : text.startsWith("/*", i) ? "*/" : undefined
    if (comment !== undefined) {
      const at = text.indexOf(comment, i + 2)
      const end = at === -1 ? text.length : at + comment.length
      out += " ".repeat(end - i)
      i = end - 1
      continue
    }
    const close = ch === "[" ? "]" : ch === "'" || ch === '"' || ch === "`" ? ch : undefined
    if (close !== undefined) {
      let end = i + 1
      while (end < text.length && (text[end] !== close || text[end + 1] === close)) {
        end += text[end] === close ? 2 : 1
      }
      out += " ".repeat(Math.min(end + 1, text.length) - i)
      i = end
      continue
    }
    if (ch === ")") depth--
    out += depth === 0 ? ch : " "
    if (ch === "(") depth++
  }
  return out
}

const NAME =
  /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[([^\]]*)\]|([^\s"`[]+))/

const SKIPPED = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/
const TABLE_CONSTRAINT = /^(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)(?![\w$])/i

/** The identifier a text begins with. */
function nameOf(text: string): string | undefined {
  const name = NAME.exec(text)
  if (name === null) return undefined
  return name[1]?.replaceAll('""', '"') ?? name[2]?.replaceAll("``", "`") ?? name[3] ?? name[4]
}

/** One definition of a CREATE TABLE text; `column` is unset for a table constraint. */
export interface TablePart {
  readonly column?: string
  readonly text: string
}

export function tableParts(sql: string): TablePart[] {
  const out: TablePart[] = []
  const shape = outline(sql)
  const open = shape.indexOf("(")
  const body = sql.slice(open + 1, shape.indexOf(")", open))
  const parts = outline(body)
  let start = 0
  for (let end = 0; end <= parts.length; end++) {
    if (end < parts.length && parts[end] !== ",") continue
    const text = body.slice(start, end)
    start = end + 1
    if (TABLE_CONSTRAINT.test(text.replace(SKIPPED, ""))) {
      out.push({ text })
      continue
    }
    const column = nameOf(text)
    if (column !== undefined) out.push({ column, text })
  }
  return out
}

/** The column definitions of a CREATE TABLE text, by name. */
export function columnTexts(sql: string): Map<string, string> {
  return new Map(
    tableParts(sql).flatMap((p) => (p.column === undefined ? [] : [[p.column, p.text] as const])),
  )
}

/** A foreign key by its columns, and what its text says about deferral. */
export interface DeferrableKey {
  readonly columns: readonly string[]
  /** `false` for `NOT DEFERRABLE`; unset when the text says nothing. */
  readonly deferrable?: false | { readonly initiallyDeferred: boolean }
}

/** The foreign keys of a CREATE TABLE text with their deferral, which no pragma returns. */
export function deferrableKeys(sql: string): DeferrableKey[] {
  return tableParts(sql).flatMap(({ column, text }): DeferrableKey[] => {
    const shape = outline(text)
    if (!/\bREFERENCES\b/i.test(shape)) return []
    const columns = column === undefined ? keyColumns(text, shape) : [column]
    const clause = /(\bNOT\s+)?\bDEFERRABLE\b(?:\s+INITIALLY\s+(DEFERRED|IMMEDIATE)\b)?/i.exec(
      shape,
    )
    if (clause === null) return [{ columns }]
    if (clause[1] !== undefined) return [{ columns, deferrable: false }]
    return [{ columns, deferrable: { initiallyDeferred: clause[2]?.toUpperCase() === "DEFERRED" } }]
  })
}

/** The columns between the first parentheses of a table constraint. */
function keyColumns(text: string, shape: string): string[] {
  const open = shape.indexOf("(")
  const list = text.slice(open + 1, shape.indexOf(")", open))
  const names = outline(list)
  const out: string[] = []
  for (let start = 0; start <= list.length;) {
    const comma = names.indexOf(",", start)
    const end = comma === -1 ? list.length : comma
    const name = nameOf(list.slice(start, end))
    if (name !== undefined) out.push(name)
    start = end + 1
  }
  return out
}

export const sameNames = (a: readonly string[], b: readonly string[]): boolean =>
  a.join("\0").toLowerCase() === b.join("\0").toLowerCase()

/** The clauses of a definition that a schema cannot declare and that change what SQLite does. */
export function undeclarableClauses(definition: string): string[] {
  const shape = outline(definition)
  const collation = collationOf(definition)
  const conflict = /\bON\s+CONFLICT\s+(?!ABORT\b)\w+/gi
  return [
    ...(collation === undefined ? [] : [`COLLATE ${collation}`]),
    ...[...shape.matchAll(conflict)].map((m) => m[0].toUpperCase().replaceAll(/\s+/g, " ")),
  ]
}

/** Whether a CREATE TABLE text says AUTOINCREMENT outside its literals and comments. */
export const isAutoincrement = (sql: string): boolean =>
  /\bAUTOINCREMENT\b/i.test(
    sql.replaceAll(
      /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g,
      " ",
    ),
  )

/** The collation a column definition names, unless it is the default one. */
export function collationOf(definition: string): string | undefined {
  const at = /\bCOLLATE\b/i.exec(outline(definition))?.index
  if (at === undefined) return undefined
  const name = /^COLLATE\s+["'`[]?(\w+)/i.exec(definition.slice(at))?.[1]
  return name === undefined || name.toUpperCase() === "BINARY" ? undefined : name
}
