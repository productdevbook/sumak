import type { SQLDialect } from "../types.ts"

interface InitDriver {
  /** The name of the adapter's sub-path and of its factory. */
  readonly adapter: string
  readonly factory: string
  /** The import of the client, and the expression that opens one; none for a binding of a Worker. */
  readonly client?: string
  readonly open?: string
  /** The statement before the instance, for a client that connects asynchronously. */
  readonly first?: string
  readonly packages: readonly string[]
  readonly types?: readonly string[]
  /** What to know before the first command. */
  readonly note?: string
}

const BUN = "the config imports a module of Bun: run the commands with bunx --bun sumak"

const BUN_SQL: InitDriver = {
  adapter: "bun-sql",
  factory: "bunSqlDriver",
  client: 'import { SQL } from "bun"',
  open: "new SQL(process.env.DATABASE_URL!)",
  packages: [],
  types: ["@types/bun"],
  note: BUN,
}

/** What `sumak init` can write, by dialect and by the name of the driver. */
export const INIT_DRIVERS: Readonly<Record<SQLDialect, Readonly<Record<string, InitDriver>>>> = {
  pg: {
    pg: {
      adapter: "pg",
      factory: "pgDriver",
      client: 'import { Pool } from "pg"',
      open: "new Pool({ connectionString: process.env.DATABASE_URL })",
      packages: ["pg"],
      types: ["@types/pg"],
    },
    postgres: {
      adapter: "postgres-js",
      factory: "postgresJsDriver",
      client: 'import postgres from "postgres"',
      open: "postgres(process.env.DATABASE_URL!)",
      packages: ["postgres"],
    },
    "neon-http": {
      adapter: "neon-http",
      factory: "neonHttpDriver",
      client: 'import { neon } from "@neondatabase/serverless"',
      open: "neon(process.env.DATABASE_URL!)",
      packages: ["@neondatabase/serverless"],
    },
    "aws-data-api": {
      adapter: "aws-data-api",
      factory: "dataApiDriver",
      client: 'import { RDSData } from "@aws-sdk/client-rds-data"',
      open: `new RDSData({}), {
        resourceArn: process.env.CLUSTER_ARN!,
        secretArn: process.env.SECRET_ARN!,
        database: process.env.DATABASE_NAME!,
      }`,
      packages: ["@aws-sdk/client-rds-data"],
      note: "the driver cannot pin a connection: pass --no-lock to the migrate commands that ask for one",
    },
    pglite: {
      adapter: "pglite",
      factory: "pgliteDriver",
      client: 'import { PGlite } from "@electric-sql/pglite"',
      open: 'new PGlite("./pgdata")',
      packages: ["@electric-sql/pglite"],
    },
    "bun-sql": BUN_SQL,
  },
  mysql: {
    mysql2: {
      adapter: "mysql2",
      factory: "mysql2Driver",
      client: 'import { createPool } from "mysql2/promise"',
      open: "createPool({ uri: process.env.DATABASE_URL })",
      packages: ["mysql2"],
    },
    "bun-sql": BUN_SQL,
  },
  sqlite: {
    "better-sqlite3": {
      adapter: "better-sqlite3",
      factory: "betterSqlite3Driver",
      client: 'import Database from "better-sqlite3"',
      open: 'new Database("app.db")',
      packages: ["better-sqlite3"],
      types: ["@types/better-sqlite3"],
    },
    "node-sqlite": {
      adapter: "node-sqlite",
      factory: "nodeSqliteDriver",
      client: 'import { DatabaseSync } from "node:sqlite"',
      open: 'new DatabaseSync("app.db")',
      packages: [],
    },
    "bun-sqlite": {
      adapter: "bun-sqlite",
      factory: "bunSqliteDriver",
      client: 'import { Database } from "bun:sqlite"',
      open: 'new Database("app.db")',
      packages: [],
      types: ["@types/bun"],
      note: BUN,
    },
    libsql: {
      adapter: "libsql",
      factory: "libsqlDriver",
      client: 'import { createClient } from "@libsql/client"',
      open: 'createClient({ url: "file:app.db", intMode: "bigint" })',
      packages: ["@libsql/client"],
    },
    d1: {
      adapter: "d1",
      factory: "d1Driver",
      packages: [],
      types: ["wrangler"],
      note: 'the config has no driver; in the Worker pass d1Driver(env.DB) of "sumak/drivers/d1" to sumak()',
    },
  },
  mssql: {
    mssql: {
      adapter: "mssql",
      factory: "mssqlDriver",
      client: 'import mssql from "mssql"',
      first: "const pool = await mssql.connect(process.env.DATABASE_URL!)",
      open: "pool, { types: mssql }",
      packages: ["mssql"],
      types: ["@types/mssql"],
    },
  },
}

const SCHEMA_FILE = "src/schema.ts"

const SCHEMA = `import { defineSchema, serial, text } from "sumak"

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
    },
  },
})
`

function configText(dialect: SQLDialect, driver: InitDriver): string {
  const { adapter, factory, client, open, first } = driver
  if (client === undefined) {
    return `import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { ${dialect}Dialect } from "sumak/${dialect}"

import { schema } from ${JSON.stringify(`./${SCHEMA_FILE}`)}

export default defineConfig({
  db: sumak({ dialect: ${dialect}Dialect(), schema }),
})
`
  }
  const [start, end] =
    first === undefined
      ? ["db: () =>\n    sumak({", "    }),"]
      : [`db: async () => {\n    ${first}\n    return sumak({`, "    })\n  },"]
  return `${client}
import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { ${factory} } from "sumak/drivers/${adapter}"
import { ${dialect}Dialect } from "sumak/${dialect}"

import { schema } from ${JSON.stringify(`./${SCHEMA_FILE}`)}

export default defineConfig({
  ${start}
      dialect: ${dialect}Dialect(),
      driver: ${factory}(${open}),
      schema,
${end}
})
`
}

/** The two files of `sumak init`, by their path. */
export function initFiles(dialect: SQLDialect, driver: string): Record<string, string> {
  return {
    "sumak.config.ts": configText(dialect, INIT_DRIVERS[dialect][driver]!),
    [SCHEMA_FILE]: SCHEMA,
  }
}

/** The commands that install what the files import; `named` adds the version of a client. */
export function installCommands(
  dialect: SQLDialect,
  driver: string,
  named: (name: string) => string,
): string[] {
  const { packages, types = [] } = INIT_DRIVERS[dialect][driver]!
  return [
    `npm install ${["sumak", ...packages.map(named)].join(" ")}`,
    `npm install --save-dev ${["@types/node", ...types].join(" ")}`,
  ]
}
