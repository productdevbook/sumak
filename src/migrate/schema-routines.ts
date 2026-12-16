import type {
  CreateFunctionNode,
  CreateTriggerNode,
  DDLNode,
  DropFunctionNode,
  DropTriggerNode,
} from "../ast/ddl-nodes.ts"
import { canonicalJson, topoOrder } from "./schema-objects.ts"

export type FunctionsList = readonly CreateFunctionNode[]
export type TriggersList = readonly CreateTriggerNode[]

export interface RoutineDiff {
  dropFirst: DDLNode[]
  create: DDLNode[]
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

function callees(node: CreateFunctionNode): Set<string> {
  const names = new Set<string>()
  const walk = (value: unknown): void => {
    if (value === null || typeof value !== "object") return
    if (Array.isArray(value)) {
      for (const v of value) walk(v)
      return
    }
    const obj = value as Record<string, unknown>
    if (obj["type"] === "function_call" && typeof obj["name"] === "string") names.add(obj["name"])
    for (const v of Object.values(obj)) walk(v)
  }
  walk(node.body)
  return names
}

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

  const dropFirst: DDLNode[] = []
  for (const key of dropTriggers) dropFirst.push(dropTriggerNode(bTrg.get(key)!))
  const dropOrder = topoOrder([...droppedFns], functionDeps(bFns)).reverse()
  for (const key of dropOrder) dropFirst.push(dropFunctionNode(bFns.get(key)!))

  const create: DDLNode[] = []
  const toCreate = [...aFns.keys()].filter(
    (k) => !bFns.has(k) || droppedFns.has(k) || replaced.has(k),
  )
  for (const key of topoOrder(toCreate, functionDeps(aFns))) {
    const node = aFns.get(key)!
    if (replaced.has(key)) create.push({ ...node, orReplace: true })
    else if (droppedFns.has(key)) create.push(withoutReplace(node))
    else create.push({ ...node })
  }
  for (const key of aTrg.keys()) {
    if (!createTriggers.has(key)) continue
    const node = aTrg.get(key)!
    create.push(dropTriggers.has(key) ? withoutReplace(node) : { ...node })
  }
  return { dropFirst, create }
}
