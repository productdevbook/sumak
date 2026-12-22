import { performance } from "node:perf_hooks"

import type { Dialect } from "./apps.ts"
import type { Result } from "./scenarios.ts"

/** Times the import of one app and its first query, in a new process. */

export interface ColdOutput {
  readonly ms: number
  readonly query: Result
}

const clients: Record<Dialect, () => Promise<unknown>> = {
  async pg() {
    const { default: pg } = await import("pg")
    return new pg.Pool()
  },
  async mysql() {
    await import("mysql2/promise")
    const { createPool } = await import("mysql2")
    return createPool({ host: "127.0.0.1" })
  },
  async sqlite() {
    const { default: Database } = await import("better-sqlite3")
    return new Database(":memory:")
  },
  async mssql() {
    const tarn = await import("tarn")
    const tedious = await import("tedious")
    const { default: mssql } = await import("mssql")
    return {
      pool: new mssql.ConnectionPool({ server: "127.0.0.1" }),
      tarn: { ...tarn, options: { min: 0, max: 10 } },
      tedious: {
        ...tedious,
        connectionFactory: () => new tedious.Connection({ server: "127.0.0.1" }),
      },
    }
  },
}

const [dialect, app] = process.argv.slice(2) as [Dialect, string]
const client = await clients[dialect]()
const start = performance.now()
const { first } = (await import(app)) as { first: (client: unknown) => Result }
const query = first(client)
const output: ColdOutput = { ms: performance.now() - start, query }
process.stdout.write(JSON.stringify(output), () => process.exit(0))
