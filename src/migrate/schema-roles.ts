import type { DDLNode } from "../ast/ddl-nodes.ts"
import type {
  AlterRoleNode,
  CreateRoleNode,
  DropRoleNode,
  GrantNode,
  RevokeNode,
  RoleAttributesNode,
} from "../ast/role-nodes.ts"
import { expandPrivileges, resolveRole, sameRole, TABLE_PRIVILEGES } from "../schema/role.ts"
import type { GrantDef, ResolvedRole, RoleDef, TablePrivilege } from "../schema/role.ts"
import { splitTableKey } from "../schema/table-key.ts"

export type RolesMap = Readonly<Record<string, RoleDef>>

export interface RoleDiff {
  create: DDLNode[]
  alter: DDLNode[]
  drop: DDLNode[]
}

function explicit(def: RoleDef): RoleAttributesNode {
  const { __brand: _brand, ...options } = def
  return options
}

export function createRoleNode(name: string, def: RoleDef): CreateRoleNode {
  return { type: "create_role", name, options: explicit(def) }
}

function alterRoleNode(name: string, before: RoleDef, after: RoleDef): AlterRoleNode {
  const b = resolveRole(before)
  const a = resolveRole(after)
  const options: { -readonly [K in keyof ResolvedRole]?: ResolvedRole[K] } = {}
  for (const key of Object.keys(a) as (keyof ResolvedRole)[]) {
    if (a[key] !== b[key]) (options as Record<string, unknown>)[key] = a[key]
  }
  return { type: "alter_role", name, options }
}

/**
 * A role is dropped only when the plan runs between two schemas: the live reader returns just
 * the roles the schema lists, so a role it does not list never reaches the `before` side.
 */
export function diffRoles(before: RolesMap, after: RolesMap, ignoreRemovals: boolean): RoleDiff {
  const out: RoleDiff = { create: [], alter: [], drop: [] }
  for (const [name, def] of Object.entries(after)) {
    const old = before[name]
    if (old === undefined) out.create.push(createRoleNode(name, def))
    else if (!sameRole(old, def)) out.alter.push(alterRoleNode(name, old, def))
  }
  if (!ignoreRemovals) {
    for (const name of Object.keys(before).reverse()) {
      if (name in after) continue
      const node: DropRoleNode = { type: "drop_role", name, ifExists: true }
      out.drop.push(node)
    }
  }
  return out
}

export interface GrantDiff {
  grant: DDLNode[]
  revoke: DDLNode[]
}

interface Group {
  readonly role: string
  readonly table: string
  readonly privileges: Set<TablePrivilege>
}

function groups(grants: readonly GrantDef[]): Map<string, Group> {
  const out = new Map<string, Group>()
  for (const g of grants) {
    const id = `${g.role}\0${g.table}`
    let group = out.get(id)
    if (group === undefined) {
      group = { role: g.role, table: g.table, privileges: new Set() }
      out.set(id, group)
    }
    for (const p of expandPrivileges(g.privileges)) group.privileges.add(p)
  }
  return out
}

function statement(
  type: "grant" | "revoke",
  group: Group,
  privileges: readonly TablePrivilege[],
): GrantNode | RevokeNode {
  const { schema, name } = splitTableKey(group.table)
  return {
    type,
    privileges: privileges.length === TABLE_PRIVILEGES.length ? ["ALL"] : [...privileges],
    table: name,
    ...(schema === undefined ? {} : { schema }),
    role: group.role,
  }
}

/**
 * GRANT for what the schema adds, REVOKE for what it removes. A grant on a table that is
 * dropped in the same plan is not revoked: the table takes its privileges with it.
 */
export function diffGrants(
  before: readonly GrantDef[],
  after: readonly GrantDef[],
  removedTables: ReadonlySet<string>,
): GrantDiff {
  const had = groups(before)
  const wants = groups(after)
  const out: GrantDiff = { grant: [], revoke: [] }
  for (const [id, want] of wants) {
    const old = had.get(id)?.privileges
    const added = TABLE_PRIVILEGES.filter((p) => want.privileges.has(p) && !old?.has(p))
    if (added.length > 0) out.grant.push(statement("grant", want, added))
  }
  for (const [id, old] of had) {
    if (removedTables.has(old.table)) continue
    const keep = wants.get(id)?.privileges
    const removed = TABLE_PRIVILEGES.filter((p) => old.privileges.has(p) && !keep?.has(p))
    if (removed.length > 0) out.revoke.push(statement("revoke", old, removed))
  }
  return out
}
