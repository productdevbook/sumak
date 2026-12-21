import type { Driver } from "../driver/types.ts"
import { HISTORY_TABLE } from "../migrate/history-table.ts"
import type { IntrospectedRole } from "./types.ts"

export const TABLE_PRIVILEGES = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
] as const

export type TablePrivilegeName = (typeof TABLE_PRIVILEGES)[number]

export interface GrantRow {
  readonly namespace: string
  readonly table: string
  readonly role: string
  readonly privilege: TablePrivilegeName
}

const placeholders = (count: number, from: number): string =>
  Array.from({ length: count }, (_, i) => `$${from + i}`).join(", ")

/** The listed roles that exist, with the attributes `pg_roles` stores. A role that does not exist is absent. */
export async function readRoleRows(
  driver: Driver,
  names: readonly string[],
): Promise<IntrospectedRole[]> {
  if (names.length === 0) return []
  const rows = (await driver.query(
    `SELECT rolname AS name, rolcanlogin AS login, rolsuper AS super, rolinherit AS inherit,
            rolcreatedb AS createdb, rolcreaterole AS createrole, rolreplication AS replication,
            rolbypassrls AS bypassrls, rolconnlimit AS "limit"
       FROM pg_roles WHERE rolname IN (${placeholders(names.length, 1)}) ORDER BY rolname`,
    [...names],
  )) as unknown as {
    name: string
    login: boolean
    super: boolean
    inherit: boolean
    createdb: boolean
    createrole: boolean
    replication: boolean
    bypassrls: boolean
    limit: number
  }[]
  return rows.map((r) => ({
    name: r.name,
    login: r.login,
    superuser: r.super,
    createdb: r.createdb,
    createrole: r.createrole,
    inherit: r.inherit,
    replication: r.replication,
    bypassrls: r.bypassrls,
    connectionLimit: Number(r.limit),
  }))
}

/**
 * The table privileges the listed roles hold, read from `relacl`. The privileges a table's owner
 * holds on it are not grants and are left out.
 */
export async function readGrantRows(
  driver: Driver,
  namespaces: readonly string[],
  roles: readonly string[],
): Promise<GrantRow[]> {
  if (roles.length === 0 || namespaces.length === 0) return []
  const rows = (await driver.query(
    `SELECT n.nspname AS ns, c.relname AS name, a.privilege_type AS priv, g.rolname AS role
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL aclexplode(c.relacl) a
       JOIN pg_roles g ON g.oid = a.grantee
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> '${HISTORY_TABLE}'
        AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = 'pg_class'::regclass AND dep.objid = c.oid AND dep.deptype = 'e')
        AND a.grantee <> c.relowner
        AND n.nspname IN (${placeholders(namespaces.length, 1)})
        AND g.rolname IN (${placeholders(roles.length, namespaces.length + 1)})
        AND a.privilege_type IN (${TABLE_PRIVILEGES.map((p) => `'${p}'`).join(", ")})
      ORDER BY n.nspname, c.relname, g.rolname, a.privilege_type`,
    [...namespaces, ...roles],
  )) as unknown as { ns: string; name: string; priv: TablePrivilegeName; role: string }[]
  return rows.map((r) => ({
    namespace: r.ns,
    table: r.name,
    role: r.role,
    privilege: r.priv,
  }))
}
