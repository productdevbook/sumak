import { InvalidSchemaError } from "../errors.ts"
import { quote } from "../utils/quote.ts"

export type TablePrivilege =
  | "SELECT"
  | "INSERT"
  | "UPDATE"
  | "DELETE"
  | "TRUNCATE"
  | "REFERENCES"
  | "TRIGGER"

export type Privilege = TablePrivilege | "ALL"

export interface RoleOptions {
  readonly login?: boolean
  readonly superuser?: boolean
  readonly createdb?: boolean
  readonly createrole?: boolean
  readonly inherit?: boolean
  readonly replication?: boolean
  readonly bypassrls?: boolean
  /** `-1` is no limit. */
  readonly connectionLimit?: number
}

export interface RoleDef extends RoleOptions {
  readonly __brand: "sumak.role"
}

export interface GrantDef {
  readonly __brand: "sumak.grant"
  readonly privileges: readonly Privilege[]
  readonly table: string
  readonly role: string
}

export interface GrantTarget {
  /** The key of a role listed in `roles`. */
  to(role: string): GrantDef
}

export const TABLE_PRIVILEGES: readonly TablePrivilege[] = Object.freeze([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
])

const BOOLEAN_OPTIONS = [
  "login",
  "superuser",
  "createdb",
  "createrole",
  "inherit",
  "replication",
  "bypassrls",
] as const

const OPTION_KEYS: ReadonlySet<string> = new Set([...BOOLEAN_OPTIONS, "connectionLimit"])

/**
 * A PostgreSQL role: `roles: { app_user: role({ login: false }) }`. There is no password
 * option; a secret belongs outside a schema value and a migration file. Roles are global to the
 * database cluster, so the migration reads and changes only the roles a schema lists.
 */
export function role(options: RoleOptions = {}): RoleDef {
  for (const key of Object.keys(options)) {
    if (key === "password") {
      throw new InvalidSchemaError(
        "role(): there is no password option; set the password outside sumak, a secret does not belong in a schema or a migration",
      )
    }
    if (!OPTION_KEYS.has(key)) {
      throw new InvalidSchemaError(
        `role(): unknown option ${quote(key)}; the options are ${[...OPTION_KEYS].join(", ")}`,
      )
    }
  }
  for (const key of BOOLEAN_OPTIONS) {
    const value = options[key]
    if (value !== undefined && typeof value !== "boolean") {
      throw new InvalidSchemaError(`role(): ${key} must be a boolean`)
    }
  }
  const limit = options.connectionLimit
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < -1)) {
    throw new InvalidSchemaError("role(): connectionLimit must be an integer, -1 or more")
  }
  return Object.freeze({ ...options, __brand: "sumak.role" as const })
}

export function isRoleDef(value: unknown): value is RoleDef {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __brand?: unknown }).__brand === "sumak.role"
  )
}

export function isGrantDef(value: unknown): value is GrantDef {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __brand?: unknown }).__brand === "sumak.grant"
  )
}

export function expandPrivileges(privileges: readonly Privilege[]): readonly TablePrivilege[] {
  const wanted = new Set<string>(privileges)
  if (wanted.has("ALL")) return TABLE_PRIVILEGES
  return TABLE_PRIVILEGES.filter((p) => wanted.has(p))
}

/**
 * Privileges on tables, to a role of the schema:
 * `grants: [grant("SELECT", "orders").to("app_user")]`. `ALL` is every table privilege.
 * Column-level grants are not managed.
 */
export function grant(privileges: Privilege | readonly Privilege[], table: string): GrantTarget {
  const list = typeof privileges === "string" ? [privileges] : [...privileges]
  if (list.length === 0) throw new InvalidSchemaError("grant(): name at least one privilege")
  for (const p of list) {
    if (p !== "ALL" && !TABLE_PRIVILEGES.includes(p)) {
      throw new InvalidSchemaError(
        `grant(): ${quote(String(p))} is not a table privilege; use ${[...TABLE_PRIVILEGES, "ALL"].join(", ")}`,
      )
    }
  }
  if (typeof table !== "string" || table === "") {
    throw new InvalidSchemaError("grant(): the table is a table key of the schema")
  }
  return {
    to(roleKey: string): GrantDef {
      if (typeof roleKey !== "string" || roleKey === "") {
        throw new InvalidSchemaError("grant(): .to() takes the key of a role of the schema")
      }
      return Object.freeze({
        __brand: "sumak.grant" as const,
        privileges: Object.freeze(list),
        table,
        role: roleKey,
      })
    },
  }
}

export interface ResolvedRole {
  readonly login: boolean
  readonly superuser: boolean
  readonly createdb: boolean
  readonly createrole: boolean
  readonly inherit: boolean
  readonly replication: boolean
  readonly bypassrls: boolean
  readonly connectionLimit: number
}

/** What PostgreSQL stores for a role: the definition completed with the defaults of CREATE ROLE. */
export function resolveRole(options: RoleOptions): ResolvedRole {
  return {
    login: options.login ?? false,
    superuser: options.superuser ?? false,
    createdb: options.createdb ?? false,
    createrole: options.createrole ?? false,
    inherit: options.inherit ?? true,
    replication: options.replication ?? false,
    bypassrls: options.bypassrls ?? false,
    connectionLimit: options.connectionLimit ?? -1,
  }
}

export function sameRole(a: RoleOptions, b: RoleOptions): boolean {
  const x = resolveRole(a)
  const y = resolveRole(b)
  return (Object.keys(x) as (keyof ResolvedRole)[]).every((k) => x[k] === y[k])
}

export type RolesMap = Readonly<Record<string, RoleDef>>
