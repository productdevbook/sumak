import type { Driver } from "../driver/types.ts"
import { compileGlobs } from "../utils/globs.ts"

/** The namespaces of the database that the patterns select, without the ones PostgreSQL owns. */
export async function matchingNamespaces(
  driver: Driver,
  patterns: readonly string[],
): Promise<string[]> {
  const matches = compileGlobs(patterns, "schemas")
  const rows = (await driver.query(
    `SELECT nspname AS name FROM pg_namespace
      WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
        AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = 'pg_namespace'::regclass
                           AND dep.objid = pg_namespace.oid AND dep.deptype = 'e')
      ORDER BY nspname`,
    [],
  )) as { name: string }[]
  return rows.map((r) => r.name).filter((name) => matches(name) !== undefined)
}
