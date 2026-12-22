import type { Library } from "./cases.ts"
import type { Result } from "./scenarios.ts"

export type Dialect = "pg" | "mysql" | "sqlite" | "mssql"

export const DIALECTS: readonly Dialect[] = ["pg", "mysql", "sqlite", "mssql"]

/** The database clients, which are in no bundle and are loaded before a cold start is timed. */
export const CLIENTS = ["pg", "mysql2", "better-sqlite3", "mssql", "tedious", "tarn"]

const SUMAK: Record<Dialect, { factory: string; driver: string; file: string; client?: string }> = {
  pg: { factory: "pgDialect", driver: "pgDriver", file: "pg" },
  mysql: {
    factory: "mysqlDialect",
    driver: "mysql2Driver",
    file: "mysql2",
    client: "client.promise()",
  },
  sqlite: { factory: "sqliteDialect", driver: "betterSqlite3Driver", file: "better-sqlite3" },
  mssql: {
    factory: "mssqlDialect",
    driver: "mssqlDriver",
    file: "mssql",
    client: "client.pool",
  },
}

const KYSELY: Record<Dialect, { name: string; config: string }> = {
  pg: { name: "PostgresDialect", config: "{ pool: client }" },
  mysql: { name: "MysqlDialect", config: "{ pool: client }" },
  sqlite: { name: "SqliteDialect", config: "{ database: client }" },
  // kysely has no adapter for a pool of the package mssql: it pools connections of tedious itself.
  mssql: { name: "MssqlDialect", config: "{ tarn: client.tarn, tedious: client.tedious }" },
}

const DRIZZLE: Record<
  Dialect,
  { driver: string; core: string; table: string; integer: string; client?: string }
> = {
  pg: { driver: "node-postgres", core: "pg-core", table: "pgTable", integer: "integer" },
  mysql: { driver: "mysql2", core: "mysql-core", table: "mysqlTable", integer: "int" },
  sqlite: {
    driver: "better-sqlite3",
    core: "sqlite-core",
    table: "sqliteTable",
    integer: "integer",
  },
  mssql: {
    driver: "node-mssql",
    core: "mssql-core",
    table: "mssqlTable",
    integer: "int",
    client: "client: client.pool",
  },
}

/**
 * The smallest program that can run one typed query on a database: the library, its dialect, its
 * own adapter for the client, one table, one select. `first(client)` prints that select. The client
 * comes ready from outside, so that no app pays for making one. sumak is imported from
 * `<root>/dist`. A `marked` app calls `coldMark()` when the library is evaluated and when its
 * instance is ready.
 */
export function appSource(
  library: Library,
  dialect: Dialect,
  root: string,
  marked = false,
): string {
  const mark = marked ? "globalThis.coldMark()\n" : ""
  if (library === "sumak") {
    const { factory, driver, file, client = "client" } = SUMAK[dialect]
    const from = (path: string) => JSON.stringify(`${root}/dist/${path}.mjs`)
    return `import { defineSchema, integer, sumak, text } from ${from("index")}
import { ${factory} } from ${from(dialect)}
import { ${driver} } from ${from(`drivers/${file}`)}

${mark}const schema = defineSchema({
  tables: { users: { id: integer().primaryKey(), name: text().notNull() } },
})
export const first = (client) => {
  const db = sumak({ dialect: ${factory}(), driver: ${driver}(${client}), schema })
${mark}  return db
    .selectFrom("users")
    .select("id", "name")
    .where(({ users }) => users.id.eq(1))
    .toSQL()
}
`
  }
  if (library === "kysely") {
    const { name, config } = KYSELY[dialect]
    return `import { Kysely, ${name} } from "kysely"

${mark}export const first = (client) => {
  const db = new Kysely({ dialect: new ${name}(${config}) })
${mark}  const query = db.selectFrom("users").select(["id", "name"]).where("id", "=", 1).compile()
  return { sql: query.sql, params: query.parameters }
}
`
  }
  const { driver, core, table, integer, client = "client" } = DRIZZLE[dialect]
  return `import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/${driver}"
import { ${integer}, ${table}, text } from "drizzle-orm/${core}"

${mark}const users = ${table}("users", {
  id: ${integer}("id").primaryKey(),
  name: text("name").notNull(),
})
export const first = (client) => {
  const db = drizzle({ ${client} })
${mark}  const query = db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, 1))
  const { sql, params } = query.toSQL()
  return { sql, params }
}
`
}

/** Whether an app printed the one select that all of them have to print. */
export function isAppQuery({ sql, params }: Result): boolean {
  const plain = sql
    .toLowerCase()
    .replaceAll(/["`[\]()]|\busers["`\]]?\./g, "")
    .replaceAll(/\s*,\s*/g, ",")
    .replaceAll(/[$@?]\w*/g, "?")
  return (
    plain === "select id,name from users where id = ?" && params.length === 1 && params[0] === 1
  )
}
