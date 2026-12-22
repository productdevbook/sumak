import { posix } from "node:path"

import {
  isCall,
  isCode,
  isMember,
  keyOf,
  memberName,
  objectArgument,
  propertyOf,
  unwrap,
} from "./ast.ts"
import type { Node } from "./ast.ts"
import type { Heading } from "./headings.ts"
import { nameOf, SourceFile } from "./source-file.ts"

export const SUMAK = ["sumak", "sumak/schema"]

/** A node and the file it is in. */
export interface Place {
  readonly file: SourceFile
  readonly node: Node
}

/** Something the codemod leaves for you, at an offset of the text as it is now. */
export interface Finding {
  readonly file: SourceFile
  readonly offset: number
  readonly message: string
  readonly heading: Heading
}

export interface Column {
  readonly property: Node
  readonly name: string
  /** The factory the column starts with, such as `text`, when it comes from sumak. */
  readonly factory: string | undefined
}

export interface Table {
  readonly file: SourceFile
  readonly key: string
  readonly keyNode: Node
  readonly columns: readonly Column[]
  /** The third argument of `defineTable()`. */
  readonly options: Place | undefined
}

export interface SchemaDefinition extends Place {
  /** The object passed to `defineSchema()`. */
  readonly input: Node | undefined
  readonly tables: readonly Table[]
  /** Every table and column is written out, so nothing is hidden from the codemod. */
  readonly complete: boolean
}

/** Every file of the run. */
export class Project {
  readonly files = new Map<string, SourceFile>()
  readonly manifests: SourceFile[] = []
  readonly failures: { readonly path: string; readonly message: string }[] = []

  constructor(sources: Iterable<readonly [path: string, text: string]>) {
    for (const [path, text] of sources) {
      const file = new SourceFile(posix.normalize(path), text)
      try {
        void file.program
      } catch (error) {
        this.failures.push({ path: file.path, message: (error as Error).message })
        continue
      }
      if (isCode(file.path)) this.files.set(file.path, file)
      else this.manifests.push(file)
    }
  }

  /** The file a relative import reads. */
  imported(from: SourceFile, source: string): SourceFile | undefined {
    if (!source.startsWith(".")) return undefined
    const path = posix.join(posix.dirname(from.path), source)
    const stem = path.replace(/\.([cm]?)js(x?)$/, ".$1ts$2")
    const names = [path, stem, ...[".ts", ".tsx", ".mts", ".js", ".mjs"].map((e) => path + e)]
    for (const name of [...names, `${path}/index.ts`, `${path}/index.js`]) {
      const file = this.files.get(name)
      if (file) return file
    }
    return undefined
  }

  /**
   * The expression a name stands for: its `const`, in this file or in the one it is imported from,
   * and `(await import("./file")).name`. Undefined when that is not certain.
   */
  valueOf({ file, node }: Place, depth = 0): Place | undefined {
    const value = unwrap(node)
    if (depth > 8) return undefined
    if (value.type === "Identifier") return this.#named(file, value.name as string, depth)
    if (isMember(value)) {
      const name = memberName(value)
      const from = unwrap(value.object as Node)
      const call = from.type === "AwaitExpression" ? (from.argument as Node) : undefined
      if (name === undefined || call?.type !== "CallExpression") return undefined
      const source = call.arguments[0] as Node | undefined
      if (call.callee.type !== "Import" || source?.type !== "StringLiteral") return undefined
      const target = this.imported(file, source.value as string)
      return target && this.#exported(target, name, depth)
    }
    return { file, node: value }
  }

  #named(file: SourceFile, name: string, depth: number): Place | undefined {
    if (depth > 8) return undefined
    const own = file.declared.get(name) ?? 0
    const found = file.imports.find((i) => i.local === name)
    if (found) {
      if (own > 0) return undefined
      const target = this.imported(file, found.source)
      return target && this.#exported(target, found.name, depth)
    }
    if (own !== 1) return undefined
    for (const statement of file.program.body as Node[]) {
      const declaration = (
        statement.type === "ExportNamedDeclaration" ? statement.declaration : statement
      ) as Node | null
      if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue
      for (const declarator of declaration.declarations as Node[])
        if (declarator.id.name === name && declarator.init)
          return this.valueOf({ file, node: declarator.init as Node }, depth + 1)
    }
    return undefined
  }

  #exported(file: SourceFile, name: string, depth: number): Place | undefined {
    if (depth > 8) return undefined
    for (const statement of file.program.body as Node[]) {
      if (statement.type === "ExportDefaultDeclaration" && name === "default")
        return this.valueOf({ file, node: statement.declaration as Node }, depth + 1)
      if (statement.type !== "ExportNamedDeclaration") continue
      const own = statement.declaration as Node | null
      if (
        own?.type === "VariableDeclaration" &&
        (own.declarations as Node[]).some((d) => d.id.name === name)
      )
        return this.#named(file, name, depth)
      const specifier = ((statement.specifiers ?? []) as Node[]).find(
        (s) => s.type === "ExportSpecifier" && nameOf(s.exported as Node) === name,
      )
      if (!specifier) continue
      const local = nameOf(specifier.local as Node)
      if (!statement.source) return this.#named(file, local, depth + 1)
      const target = this.imported(file, statement.source.value as string)
      return target && this.#exported(target, local, depth + 1)
    }
    return undefined
  }

  /** Every `defineSchema()` of the project. */
  schemas(): SchemaDefinition[] {
    return [...this.files.values()].flatMap((file) =>
      file.callsOf(SUMAK, "defineSchema").map((node) => this.#schema(file, node)),
    )
  }

  #schema(file: SourceFile, node: Node): SchemaDefinition {
    const input = objectArgument(node)
    const given = input && propertyOf(input, "tables")
    const literal = given?.type === "ObjectProperty" ? this.#literal(file, given.value) : undefined
    if (!input || !literal) return { file, node, input, tables: [], complete: false }
    const tables: Table[] = []
    let complete = true
    for (const property of literal.node.properties as Node[]) {
      const table = this.#table(literal.file, property)
      if (table) tables.push(table)
      complete &&= table !== undefined
    }
    return { file, node, input, tables, complete }
  }

  #literal(file: SourceFile, node: Node): Place | undefined {
    const place = this.valueOf({ file, node })
    return place?.node.type === "ObjectExpression" ? place : undefined
  }

  #table(file: SourceFile, property: Node): Table | undefined {
    const key = keyOf(property)
    if (key === undefined || property.type !== "ObjectProperty") return undefined
    const place = this.valueOf({ file, node: property.value as Node })
    if (!place) return undefined
    const defined =
      place.node.type === "CallExpression" &&
      place.file.refersTo(place.node.callee as Node, SUMAK, "defineTable")
    const columns = defined
      ? this.#literal(place.file, (place.node.arguments[1] ?? place.node) as Node)
      : place
    if (columns?.node.type !== "ObjectExpression") return undefined
    const found = (columns.node.properties as Node[]).map((column) => {
      const name = keyOf(column)
      return name === undefined || column.type !== "ObjectProperty"
        ? undefined
        : { property: column, name, factory: factoryOf(columns.file, column.value as Node) }
    })
    if (found.includes(undefined)) return undefined
    const options = defined ? (place.node.arguments[2] as Node | undefined) : undefined
    return {
      file: columns.file,
      key,
      keyNode: property,
      columns: found as Column[],
      options: options && { file: place.file, node: options },
    }
  }
}

function factoryOf(file: SourceFile, value: Node): string | undefined {
  let node = unwrap(value)
  while (isCall(node) && isMember(node.callee as Node)) node = unwrap(node.callee.object as Node)
  if (!isCall(node) || node.callee.type !== "Identifier") return undefined
  const local = node.callee.name as string
  return file.imports.find((i) => i.local === local && i.source.startsWith("sumak"))?.name
}
