import { ENGINE_NAMES, serverVersion, versionAtLeast } from "../../dialect/version.ts"
import { runQuery } from "../../driver/execute.ts"
import type { Driver } from "../../driver/types.ts"
import { ConnectionNotSupportedError } from "../../errors.ts"
import { planOrReason } from "../../migrate/live-differences.ts"
import { isLockFree, NO_LIMIT } from "../../migrate/lock.ts"
import { planMigration } from "../../migrate/runner.ts"
import type { Sumak } from "../../sumak.ts"
import type { SQLDialect } from "../../types.ts"
import type { Flags } from "../args.ts"
import {
  clientOf,
  inRange,
  installedVersion,
  installText,
  withoutTransactions,
} from "../clients.ts"
import type { Context } from "../context.ts"
import { CliError, errorText, failureText } from "../errors.ts"
import {
  checkedFiles,
  checkedSnapshot,
  migrationsDir,
  readMigrationFiles,
} from "../migration-files.ts"
import { packageJson } from "../package-json.ts"
import { planOptions, printWarnings, readLive } from "./live.ts"
import { destructiveCount } from "./plan-summary.ts"
import { openLines, openRenames, renamesOf } from "./renames.ts"

const SERVER: Readonly<Record<SQLDialect, string>> = {
  pg: "SELECT current_setting('server_version') AS version",
  mysql: "SELECT VERSION() AS version",
  sqlite: "SELECT sqlite_version() AS version",
  mssql: "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS version",
}

/**
 * `sumak doctor`: one line per fact about the config, the database and the migration files. Every
 * part runs, also after another failed. `--offline` sends nothing. Resolves to 1 when one failed.
 */
export async function doctor(ctx: Context, flags: Flags): Promise<number> {
  const { out } = ctx
  let failed = false
  const part = async (check: () => void | Promise<void>): Promise<void> => {
    try {
      await check()
    } catch (error) {
      failed = true
      out.error(failureText(error, flags.verbose === true))
    }
  }
  const fact = (name: string, value: string): void => out.data(`${name}: ${value}\n`)

  const { engine, version, versionGiven } = ctx.offline.dialect
  fact("dialect", `${engine} (version ${version.raw}${versionGiven ? "" : ", assumed"})`)
  if (flags.offline === true) {
    const { appDriver } = ctx
    fact("driver", appDriver === undefined ? "none" : driverText(appDriver))
    if (appDriver !== undefined) await part(() => checkClient(ctx, appDriver))
    fact("namespace", ctx.config.namespace ?? "default")
    fact("tables", String(Object.keys(ctx.offline.definition.tables).length))
    await part(() => void planMigration(ctx.offline, {}, ctx.desired))
  } else {
    await part(() => checkDatabase(ctx, fact))
  }
  await part(() => checkFiles(ctx, fact))
  return failed ? 1 : 0
}

type Fact = (name: string, value: string) => void

async function checkDatabase(ctx: Context, fact: Fact): Promise<void> {
  const { config, dialect, out } = ctx
  let db: Sumak<any, any>
  let server: string | undefined
  try {
    db = await ctx.connect()
    server = await readServer(db, SERVER[dialect])
  } catch (error) {
    if (error instanceof CliError) throw error
    const [line] = errorText(error).split("\n")
    throw new CliError("SUMAK_CLI_REFUSED", `cannot connect: ${line}`, { cause: error })
  }
  fact("server", server ?? "does not tell its version")
  const doubt = server === undefined ? undefined : serverDoubt(db, server)
  if (doubt !== undefined) out.warning(doubt)
  const driver = db.driverOrNull()!
  fact("driver", driverText(driver))
  await checkClient(ctx, driver)
  fact("namespace", config.namespace ?? (await defaultNamespace(db)))

  if (driver.capabilities.transactions !== "interactive") {
    fact("plan", "not read, the driver has no transactions")
    return
  }

  const free = await isLockFree(db).catch((error: unknown) => {
    if (error instanceof ConnectionNotSupportedError) return undefined
    throw error
  })
  fact(
    "migration lock",
    free === undefined
      ? "not read, the driver cannot pin a connection"
      : free
        ? "free"
        : "held by another session",
  )
  if (free === false) fact("plan", "not read while another session migrates")
  else fact("plan", await planText(ctx, db))
}

/** What the driver cannot do for the commands, and a client outside the peer range of sumak. */
async function checkClient({ io, out }: Context, driver: Driver): Promise<void> {
  if (driver.capabilities.transactions !== "interactive") {
    out.warning(withoutTransactions(driver.name))
  }
  const client = clientOf(driver.name)
  if (client === undefined) return
  const { peerDependencies } = await packageJson()
  const range = peerDependencies[client]
  const version = await installedVersion(io.cwd, client)
  if (range === undefined || version === undefined || inRange(version, range)) return
  out.warning(
    `${client} ${version} is installed and sumak supports ${range}; ${installText(client, peerDependencies)}`,
  )
}

/** D1 refuses the function that tells the version of SQLite. */
async function readServer(db: Sumak<any, any>, sql: string): Promise<string | undefined> {
  try {
    return String(await readValue(db, sql))
  } catch (error) {
    if (db.driver().name === "d1Driver" && errorText(error).includes("not authorized")) return
    throw error
  }
}

/** `betterSqlite3Driver` is `better-sqlite3`, as the sub-path that exports it. */
function driverText({ name = "custom", connection, capabilities }: Driver): string {
  const short = name
    .replace(/(?<=.)Driver$/, "")
    .replaceAll(/(?<=[a-z0-9])[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
  if (capabilities.transactions !== "interactive") return `${short} (no transactions)`
  return `${short} (${connection === "single" ? "single connection" : "pooled"})`
}

function serverDoubt({ dialect }: Sumak<any, any>, reported: string): string | undefined {
  const { engine, name, version, versionGiven } = dialect
  const isMariaDb = /mariadb/i.test(reported)
  if (name === "mysql" && isMariaDb !== (engine === "mariadb")) {
    return isMariaDb
      ? 'the server is MariaDB; the dialect needs mysqlDialect({ flavor: "mariadb" })'
      : 'the server is MySQL, and the dialect has the flavor "mariadb"'
  }
  const server = serverVersion(engine, reported)
  if (server === undefined) return undefined
  const { major, minor } = version
  if (versionAtLeast(server, `${major}.${minor}`)) return undefined
  const product = ENGINE_NAMES[engine]
  return versionGiven
    ? `the server is older than the ${product} ${version.raw} of the dialect`
    : `the server is older than ${product} ${version.raw}, the oldest version sumak supports`
}

async function defaultNamespace(db: Sumak<any, any>): Promise<string> {
  const dialect: SQLDialect = db.dialectName()
  switch (dialect) {
    case "pg":
      return "public"
    case "mysql":
      return String((await readValue(db, "SELECT DATABASE() AS name")) ?? "none")
    case "sqlite":
      return "main"
    case "mssql":
      return "dbo"
  }
}

async function planText(ctx: Context, db: Sumak<any, any>): Promise<string> {
  const { desired, out } = ctx
  const renames = renamesOf(ctx)
  const live = await readLive(ctx, db, desired, {}, renames)
  const open = openRenames(ctx, live.before, renames)
  if (open !== undefined) {
    for (const line of openLines(open)) out.warning(line)
  }
  printWarnings(out, live)
  const plan = planMigration(db, live.before, desired, planOptions(ctx, renames))
  const total = plan.steps.length
  if (total === 0) return "no changes"
  const lost = destructiveCount(plan)
  return `${total} statement${total === 1 ? "" : "s"}${lost === 0 ? "" : ` (${lost} destructive)`}`
}

async function checkFiles(ctx: Context, fact: Fact): Promise<void> {
  const { desired, dialect, offline, out } = ctx
  const dir = migrationsDir(ctx)
  const files = await checkedFiles(await readMigrationFiles(dir), dialect)
  const newest = await checkedSnapshot(dir, dialect, files)
  fact("migration files", files.length === 0 ? "none" : `${files.length} checked`)
  if (newest === undefined) return
  const plan = planOrReason(() => planMigration(offline, newest.schema, desired, planOptions(ctx)))
  if (typeof plan === "string" || plan.steps.length > 0) {
    out.warning(
      "the schema has changes no migration file makes; sumak migrate generate --name <name> writes them",
    )
  }
}

async function readValue(db: Sumak<any, any>, sql: string): Promise<unknown> {
  const [row] = await runQuery(
    db.driver(),
    { sql, params: [] },
    (r) => r,
    NO_LIMIT,
    db.runContext(),
  )
  return row === undefined ? undefined : Object.values(row)[0]
}
