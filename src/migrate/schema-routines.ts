import type {
  CreateFunctionNode,
  CreateTriggerNode,
  DDLNode,
  DropFunctionNode,
  DropTriggerNode,
} from "../ast/ddl-nodes.ts"
import { callNames, canonicalJson, topoOrder } from "./schema-objects.ts"

export type FunctionsList = readonly CreateFunctionNode[]
export type TriggersList = readonly CreateTriggerNode[]

export interface RoutineDiff {
  dropTriggers: DDLNode[]
  dropFunctions: DDLNode[]
  createFunctions: DDLNode[]
  createTriggers: DDLNode[]
  droppedNames: Set<string>
}

export interface RoutineDiffOptions {
  ignoreRemovals: boolean
  removedTables: ReadonlySet<string>
}

const norm = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase()

export function inputArgTypes(node: CreateFunctionNode): string[] {
  return node.args.filter((a) => a.mode !== "OUT").map((a) => a.type.trim())
}

export function functionKey(node: CreateFunctionNode): string {
  return `${node.schema ?? ""}.${node.name}(${inputArgTypes(node).map(norm).join(",")})`
}

export function triggerKey(node: CreateTriggerNode): string {
  return `${node.schema ?? ""}.${node.table}.${node.name}`
}

function withoutReplace<T extends { orReplace?: boolean }>(node: T): T {
  const copy: { orReplace?: boolean } = { ...node }
  delete copy.orReplace
  return copy as T
}

const sameNode = <T extends { orReplace?: boolean }>(a: T, b: T): boolean =>
  canonicalJson(withoutReplace(a)) === canonicalJson(withoutReplace(b))

/**
 * PostgreSQL refuses CREATE OR REPLACE FUNCTION when the return type, an input
 * parameter name, a parameter mode, or a parameter default changes.
 */
function needsRebuild(before: CreateFunctionNode, after: CreateFunctionNode): boolean {
  return (
    norm(before.returns) !== norm(after.returns) ||
    canonicalJson(before.args.map((a) => ({ ...a, type: norm(a.type) }))) !==
      canonicalJson(after.args.map((a) => ({ ...a, type: norm(a.type) })))
  )
}

function dropFunctionNode(node: CreateFunctionNode): DropFunctionNode {
  const out: DropFunctionNode = {
    type: "drop_function",
    name: node.name,
    argTypes: inputArgTypes(node),
    ifExists: true,
  }
  if (node.schema !== undefined) out.schema = node.schema
  return out
}

function dropTriggerNode(node: CreateTriggerNode): DropTriggerNode {
  const out: DropTriggerNode = {
    type: "drop_trigger",
    name: node.name,
    table: node.table,
    ifExists: true,
  }
  if (node.schema !== undefined) out.schema = node.schema
  return out
}

const callees = (node: CreateFunctionNode): Set<string> => callNames(node.body)

function functionDeps(nodes: Map<string, CreateFunctionNode>): Map<string, Set<string>> {
  const byName = new Map<string, string[]>()
  for (const [key, node] of nodes) byName.set(node.name, [...(byName.get(node.name) ?? []), key])
  const out = new Map<string, Set<string>>()
  for (const [key, node] of nodes) {
    const deps = new Set<string>()
    for (const name of callees(node)) {
      for (const k of byName.get(name) ?? []) if (k !== key) deps.add(k)
    }
    out.set(key, deps)
  }
  return out
}

function byKey<T>(items: readonly T[], keyOf: (t: T) => string): Map<string, T> {
  return new Map(items.map((i) => [keyOf(i), i]))
}

const usesFunction = (t: CreateTriggerNode, f: CreateFunctionNode): boolean =>
  t.functionName === f.name && (t.functionSchema ?? "") === (f.schema ?? "")

export function diffRoutines(
  before: { functions: FunctionsList; triggers: TriggersList },
  after: { functions: FunctionsList; triggers: TriggersList },
  opts: RoutineDiffOptions,
): RoutineDiff {
  const bFns = byKey(before.functions, functionKey)
  const aFns = byKey(after.functions, functionKey)
  const bTrg = byKey(before.triggers, triggerKey)
  const aTrg = byKey(after.triggers, triggerKey)

  const replaced = new Set<string>()
  const rebuilt = new Set<string>()
  const removedFns = new Set<string>()
  for (const [key, b] of bFns) {
    const a = aFns.get(key)
    if (!a) removedFns.add(key)
    else if (!sameNode(b, a)) (needsRebuild(b, a) ? rebuilt : replaced).add(key)
  }

  const callDeps = functionDeps(bFns)
  for (let grew = true; grew;) {
    grew = false
    for (const key of bFns.keys()) {
      if (!aFns.has(key) || rebuilt.has(key)) continue
      const hit = [...callDeps.get(key)!].some(
        (d) => rebuilt.has(d) || (removedFns.has(d) && !opts.ignoreRemovals),
      )
      if (hit) {
        replaced.delete(key)
        rebuilt.add(key)
        grew = true
      }
    }
  }

  const droppedFns = new Set<string>(rebuilt)
  if (!opts.ignoreRemovals) for (const k of removedFns) droppedFns.add(k)
  const droppedFnNodes = [...droppedFns].map((k) => bFns.get(k)!)

  const dropTriggers = new Set<string>()
  const createTriggers = new Set<string>()
  for (const [key, b] of bTrg) {
    const a = aTrg.get(key)
    const dependent = droppedFnNodes.some((f) => usesFunction(b, f))
    if (!a) {
      if (opts.ignoreRemovals) continue
      if (opts.removedTables.has(b.table) && !dependent) continue
      dropTriggers.add(key)
    } else if (!sameNode(b, a) || dependent) {
      dropTriggers.add(key)
      createTriggers.add(key)
    }
  }
  for (const key of aTrg.keys()) if (!bTrg.has(key)) createTriggers.add(key)

  const dropTriggerNodes: DDLNode[] = []
  for (const key of dropTriggers) dropTriggerNodes.push(dropTriggerNode(bTrg.get(key)!))
  const dropOrder = topoOrder([...droppedFns], functionDeps(bFns)).reverse()
  const dropFunctionNodes: DDLNode[] = dropOrder.map((key) => dropFunctionNode(bFns.get(key)!))

  const createFunctions: DDLNode[] = []
  const toCreate = [...aFns.keys()].filter(
    (k) => !bFns.has(k) || droppedFns.has(k) || replaced.has(k),
  )
  for (const key of topoOrder(toCreate, functionDeps(aFns))) {
    const node = aFns.get(key)!
    if (replaced.has(key)) createFunctions.push({ ...node, orReplace: true })
    else if (droppedFns.has(key)) createFunctions.push(withoutReplace(node))
    else createFunctions.push({ ...node })
  }
  const createTriggerNodes: DDLNode[] = []
  for (const key of aTrg.keys()) {
    if (!createTriggers.has(key)) continue
    const node = aTrg.get(key)!
    createTriggerNodes.push(dropTriggers.has(key) ? withoutReplace(node) : { ...node })
  }
  return {
    dropTriggers: dropTriggerNodes,
    dropFunctions: dropFunctionNodes,
    createFunctions,
    createTriggers: createTriggerNodes,
    droppedNames: new Set(droppedFnNodes.map((n) => n.name)),
  }
}
