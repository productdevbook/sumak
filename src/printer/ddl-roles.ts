import type { RoleAttributesNode, RoleDDLNode } from "../ast/role-nodes.ts"
import { assertFeature } from "../dialect/features.ts"
import { InvalidDdlError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import { quote } from "../utils/quote.ts"

const PRIVILEGES: ReadonlySet<string> = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
  "ALL",
])

const FLAGS: readonly (readonly [keyof RoleAttributesNode, string, string])[] = [
  ["superuser", "SUPERUSER", "NOSUPERUSER"],
  ["createdb", "CREATEDB", "NOCREATEDB"],
  ["createrole", "CREATEROLE", "NOCREATEROLE"],
  ["inherit", "INHERIT", "NOINHERIT"],
  ["login", "LOGIN", "NOLOGIN"],
  ["replication", "REPLICATION", "NOREPLICATION"],
  ["bypassrls", "BYPASSRLS", "NOBYPASSRLS"],
]

function attributes(options: RoleAttributesNode): string[] {
  const out: string[] = []
  for (const [key, on, off] of FLAGS) {
    const value = options[key]
    if (value !== undefined) out.push(value ? on : off)
  }
  if (options.connectionLimit !== undefined) {
    if (!Number.isSafeInteger(options.connectionLimit)) {
      throw new InvalidDdlError("ROLE: the connection limit must be an integer")
    }
    out.push(`CONNECTION LIMIT ${options.connectionLimit}`)
  }
  return out
}

function privilegeList(privileges: readonly string[]): string {
  if (privileges.length === 0) throw new InvalidDdlError("GRANT / REVOKE: no privilege named")
  for (const p of privileges) {
    if (!PRIVILEGES.has(p)) {
      throw new InvalidDdlError(`GRANT / REVOKE: ${quote(p)} is not a table privilege`)
    }
  }
  return privileges.join(", ")
}

/** CREATE / ALTER / DROP ROLE, GRANT and REVOKE on tables. */
export function printRoleNode(node: RoleDDLNode, dialect: SQLDialect): string {
  assertFeature(dialect, "ROLES")
  const role = (name: string): string => quoteIdentifier(name, dialect)
  switch (node.type) {
    case "create_role": {
      const attrs = attributes(node.options)
      return `CREATE ROLE ${role(node.name)}${attrs.length === 0 ? "" : ` WITH ${attrs.join(" ")}`}`
    }
    case "alter_role": {
      const attrs = attributes(node.options)
      if (attrs.length === 0) {
        throw new InvalidDdlError(`ALTER ROLE "${node.name}" has no attribute to change`)
      }
      return `ALTER ROLE ${role(node.name)} WITH ${attrs.join(" ")}`
    }
    case "drop_role":
      return `DROP ROLE${node.ifExists === true ? " IF EXISTS" : ""} ${role(node.name)}`
    case "grant":
      return `GRANT ${privilegeList(node.privileges)} ON TABLE ${quoteTableRef(node.table, dialect, node.schema)} TO ${role(node.role)}`
    case "revoke":
      return `REVOKE ${privilegeList(node.privileges)} ON TABLE ${quoteTableRef(node.table, dialect, node.schema)} FROM ${role(node.role)}`
  }
}
