import type {
  AlterPolicyNode,
  AlterTableAction,
  AlterTableNode,
  CreatePolicyNode,
  DDLNode,
  DropPolicyNode,
} from "../ast/ddl-nodes.ts"
import { policyKey } from "../schema/object-keys.ts"
import { joinTableKey, splitTableKey } from "../schema/table-key.ts"
import { callNames, canonicalJson } from "./schema-objects.ts"

export type RlsMode = "enable" | "force"
export type RlsMap = Readonly<Record<string, RlsMode>>
export type PoliciesList = readonly CreatePolicyNode[]

export interface PolicyDiff {
  dropPolicies: DDLNode[]
  dropRls: DDLNode[]
  createRls: DDLNode[]
  createPolicies: DDLNode[]
}

export interface PolicyDiffOptions {
  ignoreRemovals: boolean
  removedTables: ReadonlySet<string>
  droppedFunctions: ReadonlySet<string>
}

export { policyKey }

const command = (p: CreatePolicyNode): string => p.forCommand ?? "ALL"
const roleList = (p: { roles?: string[] }): string => canonicalJson(p.roles ?? [])
const usesFunction = (p: CreatePolicyNode, names: ReadonlySet<string>): boolean =>
  [...callNames([p.using, p.withCheck])].some((n) => names.has(n))

function alterTable(table: string, actions: AlterTableAction[]): AlterTableNode {
  const { schema, name } = splitTableKey(table)
  return {
    type: "alter_table",
    table: { type: "table_ref", name, ...(schema === undefined ? {} : { schema }) },
    actions,
  }
}

function rlsActions(before: RlsMode | undefined, after: RlsMode | undefined): AlterTableAction[] {
  if (before === after) return []
  const set = (mode: "enable" | "disable" | "force" | "no_force"): AlterTableAction => ({
    kind: "set_rls",
    mode,
  })
  if (after === undefined)
    return before === "force" ? [set("no_force"), set("disable")] : [set("disable")]
  if (before === undefined)
    return after === "force" ? [set("enable"), set("force")] : [set("enable")]
  return after === "force" ? [set("force")] : [set("no_force")]
}

function dropPolicyNode(p: CreatePolicyNode): DropPolicyNode {
  const out: DropPolicyNode = { type: "drop_policy", name: p.name, table: p.table, ifExists: true }
  if (p.schema !== undefined) out.schema = p.schema
  return out
}

function needsRecreate(b: CreatePolicyNode, a: CreatePolicyNode): boolean {
  return (
    command(b) !== command(a) ||
    !!b.restrictive !== !!a.restrictive ||
    (b.using !== undefined && a.using === undefined) ||
    (b.withCheck !== undefined && a.withCheck === undefined) ||
    ((b.roles?.length ?? 0) > 0 && (a.roles?.length ?? 0) === 0)
  )
}

function alterPolicyNode(b: CreatePolicyNode, a: CreatePolicyNode): AlterPolicyNode | undefined {
  const out: AlterPolicyNode = { type: "alter_policy", name: a.name, table: a.table }
  if (a.schema !== undefined) out.schema = a.schema
  let changed = false
  if (roleList(b) !== roleList(a) && a.roles && a.roles.length > 0) {
    out.roles = [...a.roles]
    changed = true
  }
  if (canonicalJson(b.using) !== canonicalJson(a.using) && a.using) {
    out.using = a.using
    changed = true
  }
  if (canonicalJson(b.withCheck) !== canonicalJson(a.withCheck) && a.withCheck) {
    out.withCheck = a.withCheck
    changed = true
  }
  return changed ? out : undefined
}

export function diffPolicies(
  before: { rls: RlsMap; policies: PoliciesList },
  after: { rls: RlsMap; policies: PoliciesList },
  opts: PolicyDiffOptions,
): PolicyDiff {
  const bPol = new Map(before.policies.map((p) => [policyKey(p), p]))
  const aPol = new Map(after.policies.map((p) => [policyKey(p), p]))

  const dropPolicies: DDLNode[] = []
  const createPolicies: DDLNode[] = []
  for (const [key, b] of bPol) {
    const a = aPol.get(key)
    const dependent = usesFunction(b, opts.droppedFunctions)
    if (!a) {
      if (opts.ignoreRemovals) continue
      if (opts.removedTables.has(joinTableKey(b.schema, b.table)) && !dependent) continue
      dropPolicies.push(dropPolicyNode(b))
    } else if (dependent || needsRecreate(b, a)) {
      dropPolicies.push(dropPolicyNode(b))
      createPolicies.push({ ...a })
    } else {
      const alter = alterPolicyNode(b, a)
      if (alter) createPolicies.push(alter)
    }
  }
  for (const [key, a] of aPol) if (!bPol.has(key)) createPolicies.push({ ...a })

  const dropRls: DDLNode[] = []
  const createRls: DDLNode[] = []
  const tables = new Set([...Object.keys(before.rls), ...Object.keys(after.rls)])
  for (const table of tables) {
    const b = before.rls[table]
    const a = after.rls[table]
    if (a === undefined && (opts.ignoreRemovals || opts.removedTables.has(table))) continue
    const actions = rlsActions(b, a)
    if (actions.length === 0) continue
    ;(a === undefined ? dropRls : createRls).push(alterTable(table, actions))
  }
  return { dropPolicies, dropRls, createRls, createPolicies }
}

export function policyCalls(policies: PoliciesList): Set<string> {
  return callNames(policies.map((p) => [p.using, p.withCheck]))
}
