import { walk } from "../ast.ts"
import type { Node } from "../ast.ts"
import { SUMAK } from "../project.ts"
import { nameOf, withoutItems } from "../source-file.ts"
import type { Edit, SourceFile } from "../source-file.ts"

interface Rename {
  readonly sources: readonly string[]
  readonly from: string
  readonly to: string
}

/** All of them are types. */
const RENAMES: readonly Rename[] = [
  { sources: SUMAK, from: "Selectable", to: "InferSelectModel" },
  { sources: SUMAK, from: "Insertable", to: "InferInsertModel" },
  { sources: SUMAK, from: "Updateable", to: "InferUpdateModel" },
  { sources: ["sumak/cli"], from: "SumakConfig", to: "CliConfig" },
]

const renameOf = (source: string, from: string): Rename | undefined =>
  RENAMES.find((rename) => rename.from === from && rename.sources.includes(source))

/** The text of a string literal without its quotes. */
const inside = (node: Node, text: string): Edit => ({
  start: node.start + 1,
  end: node.end - 1,
  text,
})

/** `Identifier` nodes end after their type annotation, so the end is counted from the name. */
const named = (node: Node, text: string): Edit =>
  node.type === "StringLiteral"
    ? inside(node, text)
    : { start: node.start, end: node.start + (node.name as string).length, text }

export function rewriteImports(file: SourceFile): void {
  renameTypes(file)
  moveDdlNode(file)
  mergeSchemaEntry(file)
}

/** The module name of an import, a re-export, `import()`, `require()` or an import type. */
function sourceIn(node: Node): Node | undefined {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
      return (node.source as Node | null) ?? undefined
    case "TSExternalModuleReference":
      return node.expression as Node
    case "TSImportType":
      return node.argument as Node
    case "CallExpression":
      return node.callee.type === "Import" || node.callee.name === "require"
        ? (node.arguments as Node[])[0]
        : undefined
    default:
      return undefined
  }
}

/**
 * `export *` next to that of another module. `sumak` exports more than `sumak/schema` did, and a
 * name that two `export *` give is exported by neither.
 */
export function isCrowdedStar(file: SourceFile, node: Node): boolean {
  const isStar = (other: Node) => other.type === "ExportAllDeclaration"
  return (
    isStar(node) &&
    (file.program.body as Node[]).some(
      (other) => isStar(other) && !SUMAK.includes(other.source.value as string),
    )
  )
}

function mergeSchemaEntry(file: SourceFile): void {
  const edits: Edit[] = []
  walk(file.program, (node) => {
    if (isCrowdedStar(file, node)) return
    const source = sourceIn(node)
    if (source?.type === "StringLiteral" && source.value === "sumak/schema")
      edits.push(inside(source, "sumak"))
  })
  file.edit(edits)
}

function renameTypes(file: SourceFile): void {
  const edits: Edit[] = []
  const namespaces = new Map(
    file.imports.filter((i) => i.name === "*").map((i) => [i.local, i.source]),
  )
  for (const { source, name, local, specifier } of file.imports) {
    const rename = renameOf(source, name)
    if (!rename) continue
    if (local !== name) edits.push(named(specifier.imported as Node, rename.to))
    else
      edits.push(...(renamedEverywhere(file, rename, specifier) ?? [aliased(specifier, rename.to)]))
  }
  walk(file.program, (node) => {
    if (node.type === "ExportNamedDeclaration" && node.source) {
      for (const specifier of node.specifiers as Node[]) {
        if (specifier.type !== "ExportSpecifier") continue
        const rename = renameOf(node.source.value as string, nameOf(specifier.local as Node))
        if (!rename) continue
        const same = specifier.local.start === specifier.exported.start
        edits.push(
          same
            ? named(specifier.local as Node, `${rename.to} as ${rename.from}`)
            : named(specifier.local as Node, rename.to),
        )
      }
    } else if (node.type === "TSQualifiedName" && node.left.type === "Identifier") {
      const rename = renameOf(
        namespaces.get(node.left.name as string) ?? "",
        node.right.name as string,
      )
      if (rename) edits.push(named(node.right as Node, rename.to))
    } else if (node.type === "TSImportType" && node.qualifier?.type === "Identifier") {
      const rename = renameOf(node.argument.value as string, node.qualifier.name as string)
      if (rename) edits.push(named(node.qualifier as Node, rename.to))
    }
  })
  file.edit(edits)
}

const aliased = (specifier: Node, to: string): Edit =>
  named(specifier.imported as Node, `${to} as ${specifier.local.name as string}`)

const TYPE_USES = new Set([
  "TSClassImplements",
  "TSExpressionWithTypeArguments",
  "TSInterfaceHeritage",
  "TSTypeReference",
])

/**
 * The edits that rename an imported type and its uses. Undefined when a use is not one that can be
 * renamed on its own, or when the file has the new name already.
 */
function renamedEverywhere(
  file: SourceFile,
  { from, to }: Rename,
  specifier: Node,
): Edit[] | undefined {
  const edits = new Map<number, Edit>()
  let certain = true
  walk(file.program, (node, parents) => {
    if (node.type === "TSTypeParameter") {
      const name = typeof node.name === "string" ? node.name : (node.name as Node).name
      if (name === from || name === to) certain = false
      return
    }
    if (node.type !== "Identifier") return
    if (node.name === to) certain = false
    if (node.name !== from) return
    const parent = parents.at(-1)!
    if (parent.type === "ImportSpecifier" && parent !== specifier) return
    if (parent === specifier || TYPE_USES.has(parent.type)) edits.set(node.start, named(node, to))
    else certain = false
  })
  return certain ? [...edits.values()] : undefined
}

/** `DDLNode` is an export of `sumak/ddl` only. */
function moveDdlNode(file: SourceFile): void {
  for (;;) {
    const declaration = (file.program.body as Node[]).find(
      (node) =>
        /^(?:Import|ExportNamed)Declaration$/.test(node.type) &&
        SUMAK.includes(node.source?.value as string) &&
        moved(node) !== -1,
    )
    if (!declaration) return
    const specifiers = declaration.specifiers as Node[]
    if (specifiers.length === 1) {
      file.edit([inside(declaration.source as Node, "sumak/ddl")])
      continue
    }
    const index = moved(declaration)
    const text = file.textOf(specifiers[index]!).replace(/^type\s+/, "")
    const quote = file.text[declaration.source.start as number]
    const semicolon = file.text[declaration.end - 1] === ";" ? ";" : ""
    const word = declaration.type === "ImportDeclaration" ? "import" : "export"
    file.edit([
      { ...withoutItems(file.text, specifiers, index, index), text: "" },
      {
        start: declaration.end,
        end: declaration.end,
        text: `\n${word} type { ${text} } from ${quote}sumak/ddl${quote}${semicolon}`,
      },
    ])
  }
}

function moved(declaration: Node): number {
  return (declaration.specifiers as Node[]).findIndex((specifier) => {
    const name = (specifier.imported ?? specifier.local) as Node
    return /^(?:Import|Export)Specifier$/.test(specifier.type) && nameOf(name) === "DDLNode"
  })
}
