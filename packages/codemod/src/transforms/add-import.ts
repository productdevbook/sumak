import type { Node } from "../ast.ts"
import type { Edit, SourceFile } from "../source-file.ts"

/** The local name of an export and the edit that imports it, if the file does not yet. */
export function addImport(
  file: SourceFile,
  source: string,
  name: string,
): { local: string; edits: Edit[] } {
  const known = file.localsOf([source], name)[0]
  if (known !== undefined) return { local: known, edits: [] }
  const { imports } = file
  const taken = file.declared.has(name) || imports.some((i) => i.local === name)
  const local = taken ? `${name}_` : name
  const text = taken ? `${name} as ${local}` : name

  const sibling = imports.findLast(
    (i) =>
      i.source === source &&
      i.declaration.importKind !== "type" &&
      i.specifier.type === "ImportSpecifier",
  )
  if (sibling) {
    const { end } = sibling.specifier
    return { local, edits: [{ start: end, end, text: `, ${text}` }] }
  }
  const declarations = (file.program.body as Node[]).filter((n) => n.type === "ImportDeclaration")
  const after =
    declarations.findLast((d) => (d.source.value as string).startsWith("sumak")) ??
    declarations.at(-1)!
  const quote = file.text[after.source.start as number]
  const semicolon = file.text[after.end - 1] === ";" ? ";" : ""
  const line = `\nimport { ${text} } from ${quote}${source}${quote}${semicolon}`
  return { local, edits: [{ start: after.end, end: after.end, text: line }] }
}
