import type { BunSqlClient } from "../../../src/drivers/bun-sql.ts"
import { livePorts } from "../../helpers/live-server.ts"

const { version } = (globalThis as { Bun?: { version: string } }).Bun ?? { version: "0.0.0" }
const [major, minor] = version.split(".").map(Number) as [number, number]

/** The oldest cell of the CI job runs these files on a Bun before 1.5 too. */
export const bunSqlRuns = major > 1 || (major === 1 && minor >= 5)

export type BunSqlEngine = "pg" | "mysql" | "mariadb"

/** A `Bun.SQL` on a database of the test file's own, with two connections at most. */
export async function openBunSql(engine: BunSqlEngine, database: string): Promise<BunSqlClient> {
  const { SQL } = (await import("bun" as string)) as {
    SQL: new (config: unknown) => BunSqlClient
  }
  const config = {
    adapter: engine === "pg" ? "postgres" : engine,
    hostname: "127.0.0.1",
    port: livePorts[engine],
    username: engine === "pg" ? "postgres" : "root",
    password: "sumak",
    tls: false,
    ...(engine === "pg" ? {} : { allowPublicKeyRetrieval: true }),
  }
  const root = new SQL({ ...config, database: engine === "pg" ? "postgres" : "mysql", max: 1 })
  if (engine === "pg") {
    const [known] = await root.unsafe("SELECT 1 FROM pg_database WHERE datname = $1", [database])
    if (!known) await root.unsafe(`CREATE DATABASE ${database}`)
  } else {
    await root.unsafe(`CREATE DATABASE IF NOT EXISTS ${database}`)
  }
  await root.close()
  return new SQL({ ...config, database, max: 2 })
}
