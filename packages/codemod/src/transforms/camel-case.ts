import {
  chainOf,
  chainsIn,
  isCall,
  isFunction,
  isMember,
  isRebound,
  keyOf,
  memberName,
  objectArgument,
  propertyOf,
  returned,
  statementStart,
  unwrap,
  walk,
} from "../ast.ts"
import type { Chain, Link, Node } from "../ast.ts"
import { SUMAK } from "../project.ts"
import type { Finding, Place, Project, SchemaDefinition } from "../project.ts"
import { nameOf, withoutItems } from "../source-file.ts"
import type { Edit, SourceFile } from "../source-file.ts"

const HEADING = "Column names"

/** The key the plugin gave a result column. */
const camel = (name: string): string =>
  name.replaceAll(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())

/** What `casing: "snake_case"` prints for a key; the same rule as in sumak. */
const snake = (key: string): string =>
  key
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()

/** The edits of a run, one for each range. */
class Edits {
  readonly #files = new Map<SourceFile, Map<string, Edit>>()

  add(file: SourceFile, start: number, end: number, text: string): void {
    const edits = this.#files.get(file) ?? new Map<string, Edit>()
    this.#files.set(file, edits)
    edits.set(`${start}:${end}`, { start, end, text })
  }

  apply(): void {
    for (const [file, edits] of this.#files) file.edit([...edits.values()])
  }
}

/**
 * `plugins: [camelCase()]` over snake_case keys becomes `casing: "snake_case"` over camelCase
 * keys, in the schema and in the statements. Nothing is changed unless the whole project can be.
 */
export function rewriteCamelCase(project: Project): Finding[] {
  const files = [...project.files.values()]
  const importing = files.filter(
    (file) =>
      importOf(file) !== undefined ||
      reExportOf(file) !== undefined ||
      file.callsOf(SUMAK, "camelCase").length > 0,
  )
  if (importing.length === 0) return []

  const reason = refusal(project, importing)
  const schema = project.schemas()[0]
  if (reason !== undefined || schema?.input === undefined) {
    return importing.flatMap((file) => {
      const calls = file.callsOf(SUMAK, "camelCase")
      const places = calls.length > 0 ? calls : [importOf(file)?.specifier ?? reExportOf(file)!]
      return places.map((node) => ({
        file,
        offset: node.start,
        message: `camelCase() is gone; set casing: "snake_case" in defineSchema() and write the keys in camelCase (not done here: ${reason})`,
        heading: HEADING,
      }))
    })
  }

  const names = new Map<string, string>()
  const edits = new Edits()
  for (const table of schema.tables)
    for (const { name } of table.columns) if (camel(name) !== name) names.set(name, camel(name))
  if (names.size > 0) {
    rewriteSchema(schema, schema.input, names, edits)
    for (const file of files) new Statements(file, names, edits).rewrite()
    edits.apply()
  }
  for (const file of files) removePlugin(file)
  return files.flatMap((file) => leftovers(file, names))
}

const importOf = (file: SourceFile) =>
  file.imports.find((i) => i.name === "camelCase" && SUMAK.includes(i.source))

/** `export { camelCase } from "sumak"` */
const reExportOf = (file: SourceFile): Node | undefined =>
  (file.program.body as Node[])
    .filter((node) => node.type === "ExportNamedDeclaration" && SUMAK.includes(node.source?.value))
    .flatMap((node) => node.specifiers as Node[])
    .find((s) => s.type === "ExportSpecifier" && nameOf(s.local as Node) === "camelCase")

/** Why the project cannot be changed as a whole. */
function refusal(project: Project, importing: readonly SourceFile[]): string | undefined {
  if (project.failures.length > 0) return "a file could not be read"
  const files = [...project.files.values()]
  for (const other of ["kysely", "knex"])
    if (files.some((file) => file.imports.some((i) => i.source.split("/")[0] === other)))
      return `the statements of ${other} look the same`
  const [schema, second] = project.schemas()
  if (!schema || second) return "the paths do not hold exactly one defineSchema()"
  if (!schema.complete || !schema.input) return "a table or column of the schema is not written out"
  if (propertyOf(schema.input, "casing")) return "the schema has a casing already"
  if (hasObjects(project, schema)) return "the schema has views, functions, triggers or policies"

  for (const file of files) {
    // The instance of the CLI config migrates and reads no rows.
    const configs = file.callsOf(["sumak/cli"], "defineConfig")
    for (const call of file.callsOf(SUMAK, "sumak"))
      if (
        pluginAt(file, call) === undefined &&
        !configs.some((config) => config.start < call.start && call.end < config.end)
      )
        return "a sumak() instance does not list camelCase() in its plugins"
  }
  if (importing.some((file) => reExportOf(file))) return "camelCase() is exported again"
  for (const file of importing) {
    const local = importOf(file)?.local
    if (local === undefined) return "camelCase() is not imported by its name"
    let uses = 0
    walk(file.program, (node, parents) => {
      if (node.type === "Identifier" && node.name === local)
        if (parents.at(-1)!.type !== "ImportSpecifier") uses++
    })
    const listed = file.callsOf(SUMAK, "sumak").filter((c) => pluginAt(file, c)?.direct === true)
    if (uses !== listed.length) return "camelCase() is used outside the plugins of sumak()"
  }

  for (const table of schema.tables) {
    const keys = new Set(table.columns.map((column) => camel(column.name)))
    if (keys.size !== table.columns.length)
      return `two columns of "${table.key}" have the same name in camelCase`
    if (table.columns.some((column) => column.property.value.type !== "CallExpression"))
      return `a column of "${table.key}" is not written out`
  }
  return undefined
}

const OBJECTS = new Set(["functions", "policies", "rls", "triggers", "views"])

/** Whether `.views()` or the like is called on the schema, or on a name that stands for it. */
function hasObjects(project: Project, schema: SchemaDefinition): boolean {
  let found = false
  for (const file of project.files.values())
    walk(file.program, (node) => {
      if (found || !OBJECTS.has(memberName(node) ?? "")) return
      const value = project.valueOf({ file, node: node.object as Node })
      found = value !== undefined && chainOf(value.node).base === chainOf(schema.node).base
    })
  return found
}

interface PluginPlace {
  readonly config: Node
  readonly plugins: Node
  readonly list: Node
  readonly index: number
  /** Written as `camelCase()`, not as `sumak.camelCase()`. */
  readonly direct: boolean
}

function pluginAt(file: SourceFile, call: Node): PluginPlace | undefined {
  const config = objectArgument(call)
  const plugins = config && propertyOf(config, "plugins")
  if (!config || plugins?.type !== "ObjectProperty") return undefined
  const list = unwrap(plugins.value as Node)
  if (list.type !== "ArrayExpression") return undefined
  const index = (list.elements as (Node | null)[]).findIndex(
    (item) =>
      item?.type === "CallExpression" && file.refersTo(item.callee as Node, SUMAK, "camelCase"),
  )
  if (index === -1) return undefined
  return { config, plugins, list, index, direct: list.elements[index].callee.type === "Identifier" }
}

function removePlugin(file: SourceFile): void {
  file.edit(
    file.callsOf(SUMAK, "sumak").flatMap((call) => {
      const place = pluginAt(file, call)
      if (!place) return []
      const { config, plugins, list, index } = place
      const items = (list.elements.length === 1 ? config.properties : list.elements) as Node[]
      const at = list.elements.length === 1 ? items.indexOf(plugins) : index
      return [{ ...withoutItems(file.text, items, at, at), text: "" }]
    }),
  )
  const found = importOf(file)
  if (!found) return
  const { declaration, specifier } = found
  const items = declaration.specifiers as Node[]
  const index = items.indexOf(specifier)
  file.edit([
    items.length === 1
      ? {
          start: declaration.start,
          end: file.text[declaration.end] === "\n" ? declaration.end + 1 : declaration.end,
          text: "",
        }
      : { ...withoutItems(file.text, items, index, index), text: "" },
  ])
}

const COLUMN_LISTS = new Set(["column", "columns", "expr", "primaryKey", "uniques"])

function rewriteSchema(
  schema: SchemaDefinition,
  input: Node,
  names: ReadonlyMap<string, string>,
  edits: Edits,
): void {
  const { file } = schema
  const first = (input.properties as Node[])[0]!
  const several = file.text.slice(input.start, first.start).includes("\n")
  const gap = several ? `\n${file.indentAt(first.start)}` : " "
  edits.add(file, first.start, first.start, `casing: "snake_case",${gap}`)

  for (const table of schema.tables) {
    for (const { property, name } of table.columns) {
      const key = names.get(name) ?? name
      if (key !== name) renameWord(table.file, property.key as Node, key, edits)
      if (snake(key) !== name) {
        const { end } = property.value as Node
        edits.add(table.file, end, end, `.name(${JSON.stringify(name)})`)
      }
      walk(property.value as Node, (node) => {
        if (!isCall(node) || memberName(node.callee as Node) !== "references") return
        renameText(table.file, node.arguments[1] as Node | undefined, names, edits)
      })
    }
    const { options } = table
    if (!options) continue
    walk(options.node, (node, parents) => {
      const holder = parents.findLast((parent) => parent.type !== "ArrayExpression")
      if (holder?.type === "ObjectProperty" && COLUMN_LISTS.has(keyOf(holder) ?? ""))
        renameText(options.file, node, names, edits)
    })
  }
}

function renameWord(file: SourceFile, node: Node, to: string, edits: Edits): void {
  if (node.type === "StringLiteral") edits.add(file, node.start + 1, node.end - 1, to)
  else edits.add(file, node.start, node.start + (node.name as string).length, to)
}

function renameText(
  file: SourceFile,
  node: Node | null | undefined,
  names: ReadonlyMap<string, string>,
  edits: Edits,
): void {
  if (node?.type === "StringLiteral") {
    const to = names.get(node.value as string)
    if (to !== undefined) renameWord(file, node, to, edits)
  } else if (node?.type === "ArrayExpression") {
    for (const item of node.elements as (Node | null)[]) renameText(file, item, names, edits)
  }
}

/** The methods whose text arguments are column keys. */
const TAKES_COLUMNS = new Set([
  "distinctOn",
  "fromSelect",
  "groupBy",
  "onConflict",
  "orderBy",
  "returning",
  "select",
])
/** The methods that take an object keyed by columns, or by the keys of the rows. */
const TAKES_ROW = new Set(["doUpdate", "insert", "returning", "select", "set", "update", "values"])

/** What runs or ends a statement: the calls after it take rows, not columns. */
const ENDS = new Set([
  "build",
  "catch",
  "exec",
  "explain",
  "finally",
  "first",
  "many",
  "one",
  "stream",
  "then",
  "toCompiled",
  "toSQL",
])

/** The calls that build the statement, after the one that starts it. */
function building({ links }: Chain, start?: Link): readonly Link[] {
  const from = start === undefined ? 0 : links.indexOf(start) + 1
  const end = links.findIndex((link, i) => i >= from && ENDS.has(link.name))
  return links.slice(from, end === -1 ? undefined : end)
}

/** Renames the columns in the statements of a file, where they are certain to be columns. */
class Statements {
  readonly #file: SourceFile
  readonly #names: ReadonlyMap<string, string>
  readonly #edits: Edits

  constructor(file: SourceFile, names: ReadonlyMap<string, string>, edits: Edits) {
    this.#file = file
    this.#names = names
    this.#edits = edits
  }

  rewrite(): void {
    for (const chain of chainsIn(this.#file.program)) {
      const start = statementStart(chain)
      if (start) this.#links(building(chain, start))
      const [first] = chain.links
      if (first?.name === "values" && first.args[0]?.type === "StringLiteral")
        this.#row(first.args[1])
    }
  }

  #links(links: readonly Link[]): void {
    for (const { name, args } of links) {
      for (const argument of args) {
        const value = unwrap(argument)
        if (isFunction(value)) {
          if (name === "$if" || name === "$call") this.#builder(value)
          else this.#callback(value, TAKES_ROW.has(name))
          continue
        }
        if (TAKES_COLUMNS.has(name)) renameText(this.#file, value, this.#names, this.#edits)
        if (TAKES_ROW.has(name)) this.#row(value)
      }
    }
  }

  /** `(query) => query.where(...)` */
  #builder(fn: Node): void {
    const parameter = fn.params[0] as Node | undefined
    if (parameter?.type !== "Identifier") return
    const name = parameter.name as string
    const own = new Set<Node>()
    walk(fn.body as Node, (node, parents) => {
      if (node.type === "Identifier" && node.name === name && !isRebound(name, parents))
        own.add(node)
    })
    for (const chain of chainsIn(fn.body as Node))
      if (own.has(chain.base)) this.#links(building(chain))
  }

  /** `({ users }) => users.created_at.isNull()` or `(t) => t.users.created_at.isNull()` */
  #callback(fn: Node, givesRow: boolean): void {
    const parameter = fn.params[0] as Node | undefined
    const tables = new Set<string>()
    if (parameter?.type === "ObjectPattern") {
      for (const property of parameter.properties as Node[])
        if (property.type === "ObjectProperty" && property.value.type === "Identifier")
          tables.add(property.value.name as string)
    }
    const isTable = (node: Node, parents: readonly Node[]): boolean => {
      if (node.type === "Identifier")
        return tables.has(node.name as string) && !isRebound(node.name as string, parents)
      return (
        isMember(node) &&
        node.object.type === "Identifier" &&
        parameter?.type === "Identifier" &&
        node.object.name === parameter.name &&
        !isRebound(parameter.name as string, parents)
      )
    }
    walk(fn.body as Node, (node, parents) => {
      const to = this.#names.get(memberName(node) ?? "")
      if (to !== undefined && isTable(unwrap(node.object as Node), parents))
        renameWord(this.#file, node.property as Node, to, this.#edits)
    })
    if (givesRow) this.#row(returned(fn))
  }

  #row(node: Node | undefined): void {
    const value = node && unwrap(node)
    if (value?.type === "ArrayExpression") {
      for (const item of value.elements as (Node | null)[]) if (item) this.#row(item)
    }
    if (value?.type !== "ObjectExpression") return
    for (const property of value.properties as Node[]) {
      const name = keyOf(property)
      const to = name === undefined ? undefined : this.#names.get(name)
      if (to === undefined) continue
      const text = property.shorthand === true ? `${to}: ${name}` : to
      renameWord(this.#file, property.key as Node, text, this.#edits)
    }
  }
}

/** What still says an old name, and the rows no key was mapped for. */
function leftovers(file: SourceFile, names: ReadonlyMap<string, string>): Finding[] {
  const found: Finding[] = []
  const report = (place: Place, message: string) =>
    found.push({ file: place.file, offset: place.node.start, message, heading: HEADING })

  walk(file.program, (node, parents) => {
    if (node.type === "TaggedTemplateExpression" && memberName(node.tag as Node) === "raw") {
      if (node.tag.object.name !== "String")
        report({ file, node }, "the rows of this statement keep the names of the database")
      return
    }
    const name = wordOf(node, parents)
    const to = name === undefined ? undefined : names.get(name)
    if (to !== undefined)
      report(
        { file, node },
        `the column key "${name}" is "${to}" now; rename it if this is the column`,
      )
  })
  for (const chain of chainsIn(file.program)) {
    if (!statementStart(chain)) continue
    for (const { name, args } of chain.links) {
      if (name !== "select" && name !== "returning") continue
      for (const argument of args) {
        const value = unwrap(argument)
        const [label] = isCall(value) ? (value.arguments as Node[]) : []
        if (label?.type === "StringLiteral" && memberName(value.callee as Node) === "as") {
          const key = label.value as string
          if (camel(key) !== key && !names.has(key))
            report(
              { file, node: label },
              `the row has "${key}" now; camelCase() made it "${camel(key)}"`,
            )
        }
        const row = isFunction(value) ? returned(value) : value
        if (row?.type !== "ObjectExpression") continue
        for (const property of row.properties as Node[]) {
          const key = keyOf(property)
          if (key !== undefined && camel(key) !== key)
            report(
              { file, node: property },
              `the row has "${key}" now; camelCase() made it "${camel(key)}"`,
            )
        }
      }
    }
  }
  return found
}

/** The name of a member, a key or a text: the places a column can be named in. */
function wordOf(node: Node, parents: readonly Node[]): string | undefined {
  const parent = parents.at(-1)
  if (node.type === "StringLiteral") {
    const naming =
      parent !== undefined && isCall(parent) && memberName(parent.callee as Node) === "name"
    return naming ? undefined : (node.value as string)
  }
  if (node.type !== "Identifier" || !parent) return undefined
  const isKey = parent.key === node && parent.computed !== true
  const isProperty = isMember(parent) && parent.property === node && parent.computed !== true
  return isKey || isProperty ? (node.name as string) : undefined
}
