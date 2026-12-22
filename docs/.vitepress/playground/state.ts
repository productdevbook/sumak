export type DialectId = "pg" | "mysql" | "mariadb" | "sqlite" | "mssql"

export interface DialectChoice {
  readonly label: string
  readonly module: string
  readonly factory: string
  readonly options?: Readonly<Record<string, string>>
}

export const DIALECTS: Readonly<Record<DialectId, DialectChoice>> = {
  pg: { label: "PostgreSQL", module: "sumak/pg", factory: "pgDialect" },
  mysql: { label: "MySQL", module: "sumak/mysql", factory: "mysqlDialect" },
  mariadb: {
    label: "MariaDB",
    module: "sumak/mysql",
    factory: "mysqlDialect",
    options: { flavor: "mariadb" },
  },
  sqlite: { label: "SQLite", module: "sumak/sqlite", factory: "sqliteDialect" },
  mssql: { label: "SQL Server", module: "sumak/mssql", factory: "mssqlDialect" },
}

export interface PlaygroundState {
  readonly schema: string
  readonly query: string
  readonly dialect: DialectId
}

/** The first select of the README and its schema. */
export const DEFAULT_STATE: PlaygroundState = {
  schema: `import { defineSchema, integer, serial, text } from "sumak"

export const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull(), age: integer() } },
})
`,
  query: `db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18))
  .toSQL()
`,
  dialect: "pg",
}

const isDialect = (id: string | null): id is DialectId => id !== null && Object.hasOwn(DIALECTS, id)

/** The URL fragment of a state, without its `#`. */
export function encodeState({ dialect, schema, query }: PlaygroundState): string {
  return new URLSearchParams({ dialect, schema, query }).toString()
}

/** The state in a URL fragment; undefined for a fragment of something else, such as a heading. */
export function decodeState(hash: string): PlaygroundState | undefined {
  const parts = new URLSearchParams(hash.replace(/^#/, ""))
  const [schema, query, dialect] = [parts.get("schema"), parts.get("query"), parts.get("dialect")]
  if (schema === null && query === null && dialect === null) return undefined
  return {
    schema: schema ?? DEFAULT_STATE.schema,
    query: query ?? DEFAULT_STATE.query,
    dialect: isDialect(dialect) ? dialect : DEFAULT_STATE.dialect,
  }
}
