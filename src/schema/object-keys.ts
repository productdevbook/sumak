import type { CreateFunctionNode, CreateTriggerNode } from "../ast/ddl-nodes.ts"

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

export function policyKey(node: { schema?: string; table: string; name: string }): string {
  return `${node.schema ?? ""}.${node.table}.${node.name}`
}
