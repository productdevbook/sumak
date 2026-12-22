import { objectArgument, propertyOf } from "../ast.ts"
import type { Node } from "../ast.ts"
import { SUMAK } from "../project.ts"
import { withoutItems } from "../source-file.ts"
import type { Edit, SourceFile } from "../source-file.ts"

/** The options of `sumak()` and of `createOtelListener()` that have another name. */
export function rewriteOptions(file: SourceFile): void {
  file.edit([
    ...file.callsOf(SUMAK, "sumak").flatMap((call) => optimizeEdits(file, call)),
    ...file.callsOf(["sumak/otel"], "createOtelListener").flatMap((call) => otelEdits(file, call)),
  ])
}

const without = (file: SourceFile, object: Node, property: Node): Edit => {
  const items = object.properties as Node[]
  const index = items.indexOf(property)
  return { ...withoutItems(file.text, items, index, index), text: "" }
}

function optimizeEdits(file: SourceFile, call: Node): Edit[] {
  const config = objectArgument(call)
  if (!config || propertyOf(config, "optimize")) return []
  const switched = propertyOf(config, "optimizeQueries")
  const rules = propertyOf(config, "rules")
  if (rules?.type === "ObjectMethod" || switched?.type === "ObjectMethod") return []
  const value = switched?.value as Node | undefined

  if (rules) {
    const on = !value || (value.type === "BooleanLiteral" && value.value === true)
    if (!on) return []
    const given = rules.shorthand === true ? "rules" : `rules: ${file.textOf(rules.value as Node)}`
    return [
      { start: rules.start, end: rules.end, text: `optimize: { ${given} }` },
      ...(switched ? [without(file, config, switched)] : []),
    ]
  }
  if (!switched || !value) return []
  if (value.type === "BooleanLiteral") return [without(file, config, switched)]
  const kept =
    value.type === "ObjectExpression" &&
    propertyOf(value, "rules") !== undefined &&
    propertyOf(value, "disableRules") === undefined &&
    (value.properties as Node[]).every((property) => property.type === "ObjectProperty")
  return kept ? [{ start: switched.key.start, end: switched.key.end, text: "optimize" }] : []
}

function otelEdits(file: SourceFile, call: Node): Edit[] {
  const options = objectArgument(call)
  if (!options) return []
  const edits: Edit[] = []
  const database = propertyOf(options, "dbName")
  if (database?.type === "ObjectProperty" && !propertyOf(options, "namespace")) {
    const text = database.shorthand === true ? "namespace: dbName" : "namespace"
    edits.push({ start: database.key.start, end: database.key.end, text })
  }
  const system = propertyOf(options, "dbSystem")
  if (system?.value?.type === "StringLiteral") edits.push(without(file, options, system))
  return edits
}
