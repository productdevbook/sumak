import type { PostgresJsClient } from "../../../src/drivers/postgres-js.ts"
import { livePorts } from "../../helpers/live-server.ts"

/** The `sql` of `postgres` on a database of the test file's own, with two connections at most. */
export async function openPostgresJs(database: string): Promise<PostgresJsClient> {
  const { default: postgres } = (await import("postgres" as string)) as {
    default: (config: unknown) => PostgresJsClient
  }
  const config = {
    host: "127.0.0.1",
    port: livePorts.pg,
    user: "postgres",
    password: "sumak",
    onnotice: () => {},
  }
  const root = postgres({ ...config, database: "postgres", max: 1 })
  const [known] = await root.unsafe("SELECT 1 FROM pg_database WHERE datname = $1", [database])
  if (!known) await root.unsafe(`CREATE DATABASE ${database}`)
  await root.end()
  return postgres({ ...config, database, max: 2 })
}
