export type FenceKind = "ts" | "ts norun" | "ts quickstart"

export interface Source {
  /** The line of the page that holds the first line of the code. */
  readonly line: number
  readonly code: string
}

export interface Snippet extends Source {
  readonly page: string
  readonly kind: FenceKind
  readonly setup: Source | undefined
  readonly files: readonly { readonly path: string; readonly code: string }[]
  /** The prelude in force above the fence. */
  readonly prelude: string | undefined
}

export interface Prelude {
  readonly name: string
  readonly page: string
  readonly parent: string | undefined
  readonly parts: readonly Source[]
}

export interface Page {
  readonly snippets: readonly Snippet[]
  /** The preludes of the page by name, and those of the other pages as `page#name`. */
  readonly preludes: ReadonlyMap<string, Prelude>
  readonly problems: readonly string[]
}

export type SnippetEngine = "pg" | "mysql" | "mariadb" | "sqlite" | "mssql"

export interface Expectation {
  readonly line: number
  /** The databases a label such as "MySQL:" names; none for a comment without a label. */
  readonly engines: readonly SnippetEngine[]
  readonly sql: string
  readonly params: string | undefined
}

export interface Statement extends Source {
  readonly kind: "value" | "declaration" | "other"
  /** The name a declaration gives its value. */
  readonly name: string | undefined
  readonly expected: readonly Expectation[]
}

const LABELS: Readonly<Record<string, SnippetEngine>> = {
  PostgreSQL: "pg",
  MySQL: "mysql",
  MariaDB: "mariadb",
  SQLite: "sqlite",
  "SQL Server": "mssql",
}
const labelled = new RegExp(
  "^((?:" +
    Object.keys(LABELS).join("|") +
    ")(?:, (?:" +
    Object.keys(LABELS).join("|") +
    "))*):\\s+(.*)$",
)

const SQL_STARTS = [
  /^\(*SELECT\s+\S/,
  /^\(*VALUES\s*\(/,
  /^INSERT\s+(?:INTO|IGNORE|OR)\s/,
  /^REPLACE\s+INTO\s/,
  /^UPDATE\s+(?:["`[]|TOP\b)/,
  /^DELETE\s+(?:FROM\s|TOP\b|["`[])/,
  /^MERGE\s+INTO\s/,
  /^WITH\s+(?:RECURSIVE\s+)?["`[]/,
  /^(?:CREATE|ALTER|DROP|COMMENT|GRANT|REVOKE)\s+[A-Z]/,
  /^EXPLAIN\s/,
  /^SET\s+TRANSACTION\s/,
  /^START\s+TRANSACTION\b/,
  /^BEGIN(?:$|\s[A-Z])/,
  /^(?:COMMIT|ROLLBACK)(?:$|\s[A-Z])/,
  /^(?:SAVEPOINT|RELEASE)\s/,
]

export function isSql(text: string): boolean {
  return SQL_STARTS.some((start) => start.test(text))
}

const oneSpace = (text: string): string => text.replace(/\s+/g, " ").trim()

const pageName = (page: string): string => page.replace(/^.*\//, "").replace(/\.md$/, "")

/** Reads pages that use each other's preludes: `<!-- docs:use getting-started#shop -->`. */
export function readPages(texts: ReadonlyMap<string, string>): Map<string, Page> {
  const shared = new Map<string, Prelude>()
  for (const [page, text] of texts) {
    const qualify = (name: string): string =>
      name.includes("#") ? name : `${pageName(page)}#${name}`
    for (const prelude of readPage(page, text).preludes.values()) {
      const parent = prelude.parent === undefined ? undefined : qualify(prelude.parent)
      shared.set(qualify(prelude.name), { ...prelude, parent })
    }
  }
  return new Map([...texts].map(([page, text]) => [page, readPage(page, text, shared)]))
}

/** Reads the ts fences of a Markdown page and the hidden docs: comments between them. */
export function readPage(
  page: string,
  text: string,
  shared: ReadonlyMap<string, Prelude> = new Map(),
): Page {
  const lines = text.split("\n")
  const snippets: Snippet[] = []
  const preludes = new Map(shared)
  const problems: string[] = []
  let current: string | undefined
  let setup: Source | undefined
  let files: { path: string; code: string }[] = []
  let naming: { name: string; line: number } | undefined

  const define = (name: string, line: number, parts: readonly Source[]): void => {
    if (preludes.has(name)) problems.push(`${page}:${line}: the prelude "${name}" is defined twice`)
    preludes.set(name, { name, page, parent: current, parts })
    current = name
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.trim() === "") continue
    const directive = /^<!-- docs:(\S+)(?: (\S+))?(?: -->)?$/.exec(line)
    if (directive) {
      const [, verb, argument] = directive
      const at = i + 1
      let code: string | undefined
      if (!line.endsWith("-->")) {
        const close = lines.findIndex((l, j) => j > i && l === "-->")
        if (close < 0) {
          problems.push(`${page}:${at}: this comment is never closed by a line "-->"`)
          break
        }
        code = lines.slice(i + 1, close).join("\n")
        i = close
      }
      const source = code === undefined ? undefined : { line: at + 1, code }
      if (verb === "setup" && !argument && source) setup = source
      else if (verb === "file" && argument && source)
        files.push({ path: argument, code: source.code })
      else if (verb === "prelude" && argument && source) define(argument, at, [source])
      else if (verb === "prelude" && argument) naming = { name: argument, line: at }
      else if (verb === "use" && argument && !source) {
        if (argument !== "none" && !preludes.has(argument))
          problems.push(`${page}:${at}: there is no prelude "${argument}" above this line`)
        current = argument === "none" ? undefined : argument
      } else problems.push(`${page}:${at}: cannot read "${line}"`)
      continue
    }
    if (line.includes("<!-- docs:")) problems.push(`${page}:${i + 1}: cannot read "${line}"`)
    const fence = /^(\s*)```(.*)$/.exec(line)
    if ((setup || naming || files.length > 0) && !/^```ts( norun| quickstart)?$/.test(line)) {
      problems.push(`${page}:${i + 1}: a docs: comment above must be followed by a ts fence`)
      setup = undefined
      naming = undefined
      files = []
    }
    if (!fence) continue
    const open = i
    const info = fence[2]!.trim()
    i = lines.findIndex((l, j) => j > open && l.trim() === "```")
    if (i < 0) {
      problems.push(`${page}:${open + 1}: this fence is never closed`)
      break
    }
    if (!/^(?:ts|typescript|tsx|js|javascript)\b/.test(info) || info === "ts old") continue
    if ((info !== "ts" && info !== "ts norun" && info !== "ts quickstart") || fence[1] !== "") {
      problems.push(
        `${page}:${open + 1}: a TypeScript fence is "ts", "ts norun" or "ts old" and is not indented`,
      )
      continue
    }
    const source = { line: open + 2, code: lines.slice(open + 1, i).join("\n") }
    snippets.push({ page, ...source, kind: info, setup, files, prelude: current })
    if (naming) define(naming.name, naming.line, setup ? [setup, source] : [source])
    setup = undefined
    naming = undefined
    files = []
  }
  return { snippets, preludes, problems }
}

/** The block a reader copies from README, and what its last comment says it prints. */
export function quickstartOf(readme: string): { code: string; output: string } {
  const found = readPage("README.md", readme).snippets.filter((s) => s.kind === "ts quickstart")
  if (found.length !== 1) throw new Error(`README has ${found.length} \`ts quickstart\` blocks`)
  const { code } = found[0]!
  const comment = /(?:\n\/\/ .*)+$/.exec(code)?.[0] ?? ""
  return { code: `${code}\n`, output: `${comment.replaceAll(/^\/\/ /gm, "").trimStart()}\n` }
}

const KEYWORD =
  /^(?:import|export|const|let|var|type|interface|function|async function|class|abstract class|declare|for|if|try|while|switch|return|throw)\b/

/**
 * The top-level statements of a formatted snippet, with the SQL its comments promise. A statement
 * starts at column 0 and runs over every indented line and closing bracket below it.
 */
export function statementsOf(code: string, firstLine = 1): Statement[] {
  const lines = code.split("\n")
  const statements: Statement[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (line.trim() === "" || line.startsWith("//")) {
      i++
      continue
    }
    const start = i
    let end = i
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j]!.trim() === "") continue
      if (!/^[\s)}\]]/.test(lines[j]!)) break
      end = j
    }
    const comments: { line: number; text: string }[] = []
    const trailing = /^(.*\S)\s+\/\/ (.*)$/.exec(lines[end]!)
    const body = lines.slice(start, end + 1)
    if (trailing && !trailing[1]!.trimStart().startsWith("//")) {
      body[body.length - 1] = trailing[1]!
      comments.push({ line: firstLine + end, text: trailing[2]! })
    }
    i = end + 1
    while (i < lines.length && lines[i]!.startsWith("//")) {
      comments.push({ line: firstLine + i, text: lines[i]!.replace(/^\/\/ ?/, "") })
      i++
    }
    const text = body.join("\n")
    const name = /^(?:export )?(?:const|let) (\w+)/.exec(text)?.[1]
    statements.push({
      line: firstLine + start,
      code: text,
      kind: name ? "declaration" : KEYWORD.test(text) ? "other" : "value",
      name,
      expected: expectationsOf(comments),
    })
  }
  return statements
}

function expectationsOf(comments: readonly { line: number; text: string }[]): Expectation[] {
  const found: { line: number; engines: SnippetEngine[]; sql: string; params?: string }[] = []
  let open = false
  for (const { line, text } of comments) {
    const label = labelled.exec(text)
    const params = /^params: (.*)$/.exec(text)
    const object = /^\{ sql: (["'`])(.*)\1, params: (.*) \}$/.exec(text)
    if (label) {
      const engines = label[1]!.split(", ").map((name) => LABELS[name]!)
      found.push({ line, engines, sql: label[2]! })
      open = true
    } else if (object) {
      found.push({ line, engines: [], sql: object[2]!, params: object[3]! })
      open = false
    } else if (params && open) {
      found.at(-1)!.params = params[1]!
      open = false
    } else if (open) found.at(-1)!.sql += " " + text
    else if (isSql(text)) {
      found.push({ line, engines: [], sql: text })
      open = true
    }
  }
  return found.map((e) => ({ ...e, sql: oneSpace(e.sql), params: e.params }))
}

/** What is wrong with a ts block before it is run. */
export function staticProblems(snippet: Snippet): string[] {
  if (snippet.kind !== "ts") return []
  const problems: string[] = []
  const statements = statementsOf(snippet.code, snippet.line)
  const read = new Set(statements.flatMap((s) => s.expected.map((e) => e.line)))
  for (const s of statements) {
    if (s.kind === "value" && s.code.endsWith(".toSQL()") && s.expected.length === 0)
      problems.push(
        `${snippet.page}:${s.line}: this statement ends in .toSQL() and no SQL comment follows it`,
      )
    if (s.kind === "other" && s.expected.length > 0)
      problems.push(
        `${snippet.page}:${s.expected[0]!.line}: this SQL comment follows a statement that has no value`,
      )
  }
  let previous = false
  snippet.code.split("\n").forEach((line, i) => {
    const text = line.startsWith("//") ? line.replace(/^\/\/ ?/, "") : undefined
    const stray = text !== undefined && isSql(labelled.exec(text)?.[2] ?? text)
    if (text === undefined) previous = false
    if (read.has(snippet.line + i)) previous = true
    else if (stray && !previous)
      problems.push(
        `${snippet.page}:${snippet.line + i}: this SQL comment does not directly follow a statement`,
      )
  })
  return problems
}

export function hasExpectations(snippet: Snippet): boolean {
  return snippet.kind === "ts" && statementsOf(snippet.code).some((s) => s.expected.length > 0)
}

/** The names a snippet declares at the top level, imports included. */
export function declaredNames(code: string): Set<string> {
  const names = new Set<string>()
  for (const { code: text } of statementsOf(code)) {
    const from = /^import (?:type )?([\s\S]*?) from /.exec(text)
    const declared =
      /^(?:export )?(?:declare )?(?:const|let|var|(?:async )?function\*?|(?:abstract )?class|type|interface) (\w+)/.exec(
        text,
      )
    const pattern = /^(?:export )?(?:const|let|var) [{[]([^=]*)[}\]]/.exec(text)
    if (declared) names.add(declared[1]!)
    const list = from?.[1] ?? pattern?.[1]
    if (list === undefined) continue
    for (const part of list.replace(/[{}[\]]/g, ",").split(",")) {
      const name = /(\w+)\s*$/.exec(part)?.[1]
      if (name) names.add(name)
    }
  }
  return names
}

/** The values a prelude adds: what it declares itself, not what it imports. */
export function providedNames(prelude: Prelude): string[] {
  return prelude.parts.flatMap(({ code }) =>
    statementsOf(code).flatMap(({ code: text }) => {
      const name = /^(?:const|let|(?:async )?function|class) (\w+)/.exec(text)?.[1]
      return name ? [name] : []
    }),
  )
}

/** Import lines for the names the code uses and does not declare, nearest prelude first. */
export function preludeImports(
  code: string,
  from: string | undefined,
  preludes: ReadonlyMap<string, Prelude>,
  path: (name: string) => string,
): string {
  const known = declaredNames(code)
  const imports: string[] = []
  for (let name = from; name !== undefined; name = preludes.get(name)?.parent) {
    const prelude = preludes.get(name)
    if (!prelude) break
    const wanted = providedNames(prelude).filter(
      (n) => !known.has(n) && new RegExp("(?<![\\w$])" + n + "(?![\\w$])").test(code),
    )
    for (const n of wanted) known.add(n)
    if (wanted.length > 0) imports.push(`import { ${wanted.join(", ")} } from "${path(name)}"`)
  }
  return imports.join(";")
}

/** The snippet with each statement that has an SQL comment handed to "$docs"; lines stay in place. */
export function instrument(snippet: Snippet): string {
  const lines = snippet.code.split("\n")
  for (const s of statementsOf(snippet.code)) {
    if (s.expected.length === 0) continue
    const from = s.line - 1
    const to = from + s.code.split("\n").length - 1
    const at = snippet.line + from
    if (s.kind === "value") {
      const wait = /\bawait\b/.test(s.code) ? "async " : ""
      const body = s.code.split("\n")
      body[0] = `await $docs.value(${at}, ${wait}(db) => (${body[0]}`
      body[body.length - 1] += "), () => db);"
      lines.splice(from, body.length, ...body)
    } else if (s.kind === "declaration") {
      lines[to] = s.code.split("\n").at(-1)! + `; await $docs.declared(${at}, ${s.name});`
    }
  }
  return lines.join("\n")
}

function printParams(params: readonly unknown[]): string {
  return JSON.stringify(params, (_, value: unknown) =>
    typeof value === "bigint" ? `${value}n` : value,
  )
}

function asJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text))
  } catch {
    return text
  }
}

/** Compares what sumak printed with the comment; an empty list when they are the same. */
export function compare(
  page: string,
  expected: Expectation,
  actual: { readonly sql: string; readonly params: readonly unknown[] },
): string[] {
  const problems: string[] = []
  const where = `${page}:${expected.line}`
  const label = expected.engines.length > 0 ? ` (${expected.engines.join(", ")})` : ""
  if (oneSpace(actual.sql) !== expected.sql)
    problems.push(
      `${where}: the SQL differs${label}\n  comment: ${expected.sql}\n  printed: ${oneSpace(actual.sql)}`,
    )
  const params = printParams(actual.params)
  const wanted = expected.params === undefined ? "[]" : asJson(expected.params)
  if (params !== wanted)
    problems.push(
      `${where}: the parameters differ${label}\n  comment: ${
        expected.params === undefined ? "no params line" : `params: ${wanted}`
      }\n  printed: params: ${params}`,
    )
  return problems
}

/** Compares a comment below a schema with the DDL of that schema: one statement must contain it. */
export function compareDdl(
  page: string,
  expected: Expectation,
  engine: SnippetEngine,
  statements: readonly string[],
): string[] {
  const printed = statements.map(oneSpace)
  if (printed.some((sql) => sql.includes(expected.sql))) return []
  return [
    `${page}:${expected.line}: no DDL of this schema contains the comment (${engine})\n  comment: ${expected.sql}\n  printed: ${printed.join("\n           ")}`,
  ]
}
