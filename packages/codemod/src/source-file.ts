import { boundNames, isFunction, parseCode, walk } from "./ast.ts"
import type { Node } from "./ast.ts"

/** Replaces the text from `start` to `end`; the same offset twice inserts. */
export interface Edit {
  readonly start: number
  readonly end: number
  readonly text: string
}

/** A name a file imports, or re-exports, from a module. */
export interface Imported {
  readonly source: string
  /** The name in the module; `*` for the whole namespace. */
  readonly name: string
  readonly local: string
  readonly declaration: Node
  readonly specifier: Node
}

/** The offset an edited text had before the edits. */
function offsetBefore(edits: readonly Edit[], offset: number): number {
  let shift = 0
  for (const edit of edits) {
    const start = edit.start + shift
    if (offset < start) break
    if (offset < start + edit.text.length) return edit.start
    shift += edit.text.length - (edit.end - edit.start)
  }
  return offset - shift
}

export class SourceFile {
  readonly path: string
  readonly original: string
  text: string
  #program: Node | undefined
  #declared: ReadonlyMap<string, number> | undefined
  readonly #passes: (readonly Edit[])[] = []

  constructor(path: string, text: string) {
    this.path = path
    this.original = text
    this.text = text
  }

  /** The tree of the text as it is now. A syntax error throws. */
  get program(): Node {
    this.#program ??= parseCode(this.path, this.text)
    return this.#program
  }

  /** Applies edits that do not overlap, all of them given for the text as it is now. */
  edit(edits: readonly Edit[]): void {
    if (edits.length === 0) return
    const sorted = edits.toSorted((a, b) => a.start - b.start || a.end - b.end)
    let text = ""
    let at = 0
    for (const edit of sorted) {
      if (edit.start < at) throw new Error(`${this.path}: two edits overlap at ${edit.start}`)
      text += this.text.slice(at, edit.start) + edit.text
      at = edit.end
    }
    this.text = text + this.text.slice(at)
    this.#passes.push(sorted)
    this.#program = undefined
    this.#declared = undefined
  }

  textOf(node: Node): string {
    return this.text.slice(node.start, node.end)
  }

  /** The line of an offset, in the text as it is now or in the one the file came with. */
  line(offset: number, of: "current" | "original"): number {
    if (of === "current") return this.text.slice(0, offset).split("\n").length
    const before = this.#passes.reduceRight((at, edits) => offsetBefore(edits, at), offset)
    return this.original.slice(0, before).split("\n").length
  }

  /** The white space the line of an offset starts with. */
  indentAt(offset: number): string {
    const line = this.text.slice(this.text.lastIndexOf("\n", offset - 1) + 1)
    return /^[ \t]*/.exec(line)![0]
  }

  /** What the file imports by name or as a namespace. */
  get imports(): Imported[] {
    return (this.program.body as Node[])
      .filter((node) => node.type === "ImportDeclaration")
      .flatMap((declaration) =>
        (declaration.specifiers as Node[]).map((specifier) => ({
          source: declaration.source.value as string,
          name:
            specifier.type === "ImportSpecifier"
              ? nameOf(specifier.imported as Node)
              : specifier.type === "ImportDefaultSpecifier"
                ? "default"
                : "*",
          local: specifier.local.name as string,
          declaration,
          specifier,
        })),
      )
  }

  /** How often the file itself binds each name to a value, imports left out. */
  get declared(): ReadonlyMap<string, number> {
    this.#declared ??= declaredIn(this.program)
    return this.#declared
  }

  /** The local names of an export, without those the file binds a second time. */
  localsOf(sources: readonly string[], name: string): string[] {
    return this.imports
      .filter((i) => i.name === name && sources.includes(i.source) && !this.declared.has(i.local))
      .map((i) => i.local)
  }

  /** Whether `node` is a use of this export as a value: `name` or `namespace.name`. */
  refersTo(node: Node, sources: readonly string[], name: string): boolean {
    if (node.type === "Identifier")
      return this.localsOf(sources, name).includes(node.name as string)
    return (
      node.type === "MemberExpression" &&
      node.computed !== true &&
      node.property.name === name &&
      node.object.type === "Identifier" &&
      this.localsOf(sources, "*").includes(node.object.name as string)
    )
  }

  /** The calls of an export. */
  callsOf(sources: readonly string[], name: string): Node[] {
    if (!this.imports.some((i) => sources.includes(i.source))) return []
    const calls: Node[] = []
    walk(this.program, (node) => {
      if (node.type === "CallExpression" && this.refersTo(node.callee as Node, sources, name))
        calls.push(node)
    })
    return calls
  }
}

/** The text of a name in an import or export list, which can be a string. */
export function nameOf(node: Node): string {
  return (node.type === "StringLiteral" ? node.value : node.name) as string
}

function declaredIn(program: Node): Map<string, number> {
  const found = new Map<string, number>()
  const add = (names: readonly string[]) => {
    for (const name of names) found.set(name, (found.get(name) ?? 0) + 1)
  }
  walk(program, (node) => {
    if (node.type === "VariableDeclarator") add(boundNames(node.id as Node))
    else if (node.type === "CatchClause") add(boundNames(node.param as Node | null))
    else if (/^(?:Function|Class)(?:Declaration|Expression)$/.test(node.type))
      add(boundNames(node.id as Node | null))
    if (isFunction(node) || /^(?:FunctionDeclaration|ObjectMethod|Class\w*Method)$/.test(node.type))
      for (const parameter of node.params as Node[]) add(boundNames(parameter))
  })
  return found
}

const SPACE_AND_COMMENTS = /^(?:\s|\/\*[^]*?\*\/|\/\/[^\n]*(?:\n|$))*/

/**
 * The range that takes the items `from` to `to` out of a list between brackets, with the comma
 * that goes with them.
 */
export function withoutItems(
  text: string,
  items: readonly Node[],
  from: number,
  to: number,
): { start: number; end: number } {
  let { start } = items[from]!
  let { end } = items[to]!
  const gap = SPACE_AND_COMMENTS.exec(text.slice(end))![0].length
  const comma = text[end + gap] === ","
  if (comma) end += gap + 1
  if (to < items.length - 1) {
    end += /^\s*/.exec(text.slice(end))![0].length
    return { start, end }
  }
  const before = text.slice(0, start).trimEnd()
  // What follows must not move up into a line comment.
  const commented = before.slice(before.lastIndexOf("\n") + 1).includes("//")
  const line = text.slice(before.length, start).indexOf("\n") + 1
  if (commented && line > 0 && !/^[ \t]*\r?\n/.test(text.slice(end)))
    return { start: before.length + line, end }
  start = before.length
  if (!comma && text[start - 1] === ",") start--
  return { start, end }
}
