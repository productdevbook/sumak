/** Attributes of a role, as `CREATE ROLE` and `ALTER ROLE` take them; an attribute left out is not printed. */
export interface RoleAttributesNode {
  login?: boolean
  superuser?: boolean
  createdb?: boolean
  createrole?: boolean
  inherit?: boolean
  replication?: boolean
  bypassrls?: boolean
  connectionLimit?: number
}

/** `CREATE ROLE name [WITH option ...]`. PostgreSQL only; there is no password option. */
export interface CreateRoleNode {
  type: "create_role"
  name: string
  options: RoleAttributesNode
}

/** `ALTER ROLE name WITH option ...`. PostgreSQL only. */
export interface AlterRoleNode {
  type: "alter_role"
  name: string
  options: RoleAttributesNode
}

/** `DROP ROLE [IF EXISTS] name`. PostgreSQL only. Never `DROP OWNED` or `REASSIGN OWNED`. */
export interface DropRoleNode {
  type: "drop_role"
  name: string
  ifExists?: boolean
}

/** `GRANT privileges ON TABLE table TO role`. `privileges` are table privileges or `ALL`. */
export interface GrantNode {
  type: "grant"
  privileges: readonly string[]
  table: string
  schema?: string
  role: string
}

/** `REVOKE privileges ON TABLE table FROM role`. */
export interface RevokeNode {
  type: "revoke"
  privileges: readonly string[]
  table: string
  schema?: string
  role: string
}

export type RoleDDLNode = CreateRoleNode | AlterRoleNode | DropRoleNode | GrantNode | RevokeNode
