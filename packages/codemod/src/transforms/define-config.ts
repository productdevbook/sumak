import {
  chainOf,
  isCall,
  isFunction,
  isMember,
  objectArgument,
  propertyOf,
  unwrap,
  walk,
} from "../ast.ts"
import type { Node } from "../ast.ts"
import { SUMAK } from "../project.ts"
import type { Place, Project } from "../project.ts"
import { withoutItems } from "../source-file.ts"
import type { Edit, SourceFile } from "../source-file.ts"
import { addImport } from "./add-import.ts"

const DIALECTS = new Set(["mssql", "mysql", "pg", "sqlite"])

/** `defineConfig({ dialect, driver, schema, outFile })` becomes `defineConfig({ db, introspect })`. */
export function rewriteDefineConfig(project: Project, file: SourceFile): void {
  for (;;) {
    const edits = file
      .callsOf(["sumak/cli"], "defineConfig")
      .map((call) => editsFor(project, file, call))
      .find((found) => found !== undefined)
    if (!edits) return
    file.edit(edits)
  }
}

function editsFor(project: Project, file: SourceFile, call: Node): Edit[] | undefined {
  const config = objectArgument(call)
  if (!config) return undefined
  const items = config.properties as Node[]
  if (items.some((item) => item.type === "SpreadElement")) return undefined
  if (propertyOf(config, "db") || propertyOf(config, "introspect")) return undefined
  const dialect = propertyOf(config, "dialect")
  const driver = propertyOf(config, "driver")
  const schema = propertyOf(config, "schema")
  if (!dialect || !driver || !schema) return undefined
  const name = dialect.value as Node | undefined
  if (name?.type !== "StringLiteral" || !DIALECTS.has(name.value as string)) return undefined
  const schemaExpression = result(schema)
  if (!schemaExpression || !isSchema(project, { file, node: schemaExpression })) return undefined
  const driverText = driverOf(file, driver)
  if (driverText === undefined) return undefined

  const outFile = propertyOf(config, "outFile")
  if (outFile && outFile.type !== "ObjectProperty") return undefined
  const sumak = addImport(file, "sumak", "sumak")
  const factory = addImport(file, `sumak/${name.value}`, `${name.value}Dialect`)
  const schemaText = file.textOf(schemaExpression)
  const options = [
    `dialect: ${factory.local}()`,
    `driver: ${driverText}`,
    schemaText === "schema" ? "schema" : `schema: ${schemaText}`,
  ]
  const waits = driverText.startsWith("await ") || hasAwait(schemaExpression) || hasAwait(driver)
  const arrow = waits ? "db: async () =>" : "db: () =>"
  const places = [dialect, driver, schema].map((p) => items.indexOf(p)).sort((a, b) => a - b)
  const first = items[places[0]!]!
  const moved = items.slice(places[0], places.at(-1)! + 1)
  // The options leave their lines, and a comment between them would be lost.
  const noted = moved.some((item, i) => {
    const next = moved[i + 1]
    return next !== undefined && /\/[/*]/.test(file.text.slice(item.end, next.start))
  })
  if (noted) return undefined
  const several = file.text.slice(config.start, first.start).includes("\n")
  const indent = file.indentAt(first.start)
  const text = several
    ? `${arrow}\n${indent}  ${sumak.local}({\n${options.map((o) => `${indent}    ${o},\n`).join("")}${indent}  })`
    : `${arrow} ${sumak.local}({ ${options.join(", ")} })`

  return [
    { start: first.start, end: first.end, text },
    ...runs(places.slice(1)).map(([from, to]) => ({
      ...withoutItems(file.text, items, from, to),
      text: "",
    })),
    ...(outFile
      ? [{ start: outFile.start, end: outFile.end, text: introspect(file, outFile) }]
      : []),
    ...sumak.edits,
    ...factory.edits,
  ]
}

const introspect = (file: SourceFile, outFile: Node): string =>
  `introspect: { ${file.textOf(outFile)} }`

/** Neighbouring indexes as ranges: 1, 2, 5 is [1, 2] and [5, 5]. */
function runs(indexes: readonly number[]): [from: number, to: number][] {
  const found: [number, number][] = []
  for (const index of indexes) {
    const last = found.at(-1)
    if (last?.[1] === index - 1) last[1] = index
    else found.push([index, index])
  }
  return found
}

/** What `() => x`, `() => { return x }` and the method form of a property give back. */
function result(property: Node): Node | undefined {
  const fn = property.type === "ObjectMethod" ? property : unwrap(property.value as Node)
  if (fn.type !== "ObjectMethod" && !isFunction(fn)) return undefined
  if (fn.generator === true || (fn.params as Node[]).length > 0) return undefined
  const body = fn.body as Node
  if (body.type !== "BlockStatement") return body
  const [only, ...rest] = body.body as Node[]
  return only?.type === "ReturnStatement" && rest.length === 0
    ? ((only.argument as Node | null) ?? undefined)
    : undefined
}

function isSchema(project: Project, place: Place): boolean {
  const value = project.valueOf(place)
  if (!value) return false
  const { base } = chainOf(value.node)
  return isCall(base) && value.file.refersTo(base.callee as Node, SUMAK, "defineSchema")
}

/** The driver as an expression, awaited unless it is known not to be a promise. */
function driverOf(file: SourceFile, property: Node): string | undefined {
  const expression = result(property)
  if (!expression) {
    const value = property.value ? unwrap(property.value as Node) : undefined
    return value?.type === "Identifier" || (value && isMember(value))
      ? `await ${file.textOf(value)}()`
      : undefined
  }
  const text = file.textOf(expression)
  if (expression.type === "Identifier" || isAwaited(expression)) return text
  if (isCall(expression)) {
    const local = expression.callee.name as string | undefined
    const own = file.imports.some(
      (i) =>
        i.local === local && i.source.startsWith("sumak/drivers/") && !file.declared.has(i.local),
    )
    return own ? text : `await ${text}`
  }
  return isMember(expression) ? `await ${text}` : `await (${text})`
}

const isAwaited = (node: Node): boolean => node.type === "AwaitExpression"

function hasAwait(root: Node): boolean {
  let found = false
  walk(root, (node) => {
    found ||= isAwaited(node)
  })
  return found
}
