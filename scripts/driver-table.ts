import { readFileSync } from "node:fs"

export interface DriverRow {
  /** The `sumak/drivers/*` entry. */
  readonly entry: string
  readonly factory: string
  readonly database: string
  /** The npm packages it takes, as `peerDependencies` names them; the first is the client itself. */
  readonly packages: readonly string[]
  /** Where the client comes from when it is no package. */
  readonly runtime?: string
}

export const DRIVERS: readonly DriverRow[] = [
  {
    entry: "pg",
    factory: "pgDriver",
    database: "PostgreSQL",
    packages: ["pg", "pg-cursor", "pg-copy-streams"],
  },
  {
    entry: "postgres-js",
    factory: "postgresJsDriver",
    database: "PostgreSQL",
    packages: ["postgres"],
  },
  {
    entry: "neon-http",
    factory: "neonHttpDriver",
    database: "Neon (PostgreSQL)",
    packages: ["@neondatabase/serverless"],
  },
  {
    entry: "aws-data-api",
    factory: "dataApiDriver",
    database: "Aurora PostgreSQL",
    packages: ["@aws-sdk/client-rds-data"],
  },
  {
    entry: "pglite",
    factory: "pgliteDriver",
    database: "PGlite",
    packages: ["@electric-sql/pglite"],
  },
  { entry: "mysql2", factory: "mysql2Driver", database: "MySQL, MariaDB", packages: ["mysql2"] },
  {
    entry: "better-sqlite3",
    factory: "betterSqlite3Driver",
    database: "SQLite",
    packages: ["better-sqlite3"],
  },
  {
    entry: "node-sqlite",
    factory: "nodeSqliteDriver",
    database: "SQLite",
    packages: [],
    runtime: "`node:sqlite` of Node",
  },
  {
    entry: "bun-sql",
    factory: "bunSqlDriver",
    database: "PostgreSQL, MySQL, MariaDB",
    packages: [],
    runtime: "`Bun.SQL`, Bun 1.5 or newer",
  },
  {
    entry: "bun-sqlite",
    factory: "bunSqliteDriver",
    database: "SQLite",
    packages: [],
    runtime: "`bun:sqlite`, Bun 1.3 or newer",
  },
  {
    entry: "d1",
    factory: "d1Driver",
    database: "Cloudflare D1",
    packages: [],
    runtime: "a D1 binding of a Cloudflare Worker",
  },
  {
    entry: "libsql",
    factory: "libsqlDriver",
    database: "libSQL, Turso",
    packages: ["@libsql/client"],
  },
  { entry: "mssql", factory: "mssqlDriver", database: "SQL Server", packages: ["mssql"] },
]

export function driverTable(ranges: Readonly<Record<string, string>>): string {
  const client = (row: DriverRow): string =>
    row.runtime ?? row.packages.map((name) => `\`${name}\` \`${ranges[name] ?? "?"}\``).join(", ")
  const head = ["Entry", "Factory", "Database", "Client"]
  const body = DRIVERS.map((row) => [
    `\`sumak/drivers/${row.entry}\``,
    `\`${row.factory}\``,
    row.database,
    client(row),
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i]!.length)))
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((cell, i) => cell.padEnd(widths[i]!)).join(" | ")} |`
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...body.map(line)].join("\n")
}

if (process.argv[1]?.endsWith("driver-table.ts")) {
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
    peerDependencies: Record<string, string>
  }
  process.stdout.write(`${driverTable(manifest.peerDependencies)}\n`)
}
