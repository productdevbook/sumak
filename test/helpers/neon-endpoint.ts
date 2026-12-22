import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"

import { livePorts } from "./live-server.ts"

interface Statement {
  readonly query: string
  readonly params: readonly unknown[]
}

interface Client {
  query(config: unknown): Promise<{
    command: string
    rowCount: number | null
    fields: { name: string; dataTypeID: number }[]
    rows: unknown[]
  }>
}

const LEVELS: Record<string, string> = {
  ReadUncommitted: "READ UNCOMMITTED",
  ReadCommitted: "READ COMMITTED",
  RepeatableRead: "REPEATABLE READ",
  Serializable: "SERIALIZABLE",
}

const ERROR_FIELDS = [
  "message",
  "severity",
  "code",
  "detail",
  "schema",
  "table",
  "column",
  "constraint",
]

const asText = { getTypeParser: () => (text: string) => text }

async function answer(client: Client, { query, params }: Statement) {
  const result = await client.query({
    text: query,
    values: params,
    rowMode: "array",
    types: asText,
  })
  const fields = result.fields.map(({ name, dataTypeID }) => ({ name, dataTypeID }))
  return { command: result.command, rowCount: result.rowCount, fields, rows: result.rows }
}

function beginOf(request: IncomingMessage): string {
  const header = (name: string) => request.headers[`neon-batch-${name}`]
  const level = header("isolation-level")
  const parts = ["BEGIN"]
  if (level !== undefined) parts.push(`ISOLATION LEVEL ${LEVELS[String(level)]}`)
  if (header("read-only") !== undefined)
    parts.push(header("read-only") === "true" ? "READ ONLY" : "READ WRITE")
  if (header("deferrable") !== undefined)
    parts.push(header("deferrable") === "true" ? "DEFERRABLE" : "NOT DEFERRABLE")
  return parts.join(" ")
}

async function bodyOf(request: IncomingMessage): Promise<Statement | { queries: Statement[] }> {
  let text = ""
  for await (const chunk of request.setEncoding("utf8")) text += chunk
  return JSON.parse(text) as Statement | { queries: Statement[] }
}

/**
 * Answers HTTP requests as the SQL endpoint of Neon does, with the PostgreSQL server of the live
 * tests behind it. It follows what the client sends and reads; it is not Neon.
 */
export async function neonEndpoint(
  database: string,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const { default: pg } = (await import("pg" as string)) as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    default: { Pool: new (config: unknown) => any }
  }
  const pool = new pg.Pool({
    host: "127.0.0.1",
    port: livePorts.pg,
    user: "postgres",
    password: "sumak",
    database,
    max: 4,
  })
  const run = async (request: IncomingMessage): Promise<unknown> => {
    for (const name of ["neon-raw-text-output", "neon-array-mode"]) {
      if (request.headers[name] !== "true") throw new Error(`${name} is missing`)
    }
    const body = await bodyOf(request)
    const client = await pool.connect()
    try {
      if (!("queries" in body)) return await answer(client, body)
      await client.query(beginOf(request))
      try {
        const results: unknown[] = []
        for (const statement of body.queries) results.push(await answer(client, statement))
        await client.query("COMMIT")
        return { results }
      } catch (error) {
        await client.query("ROLLBACK")
        throw error
      }
    } finally {
      client.release()
    }
  }
  const server = createServer((request, response) => {
    run(request).then(
      (result) => response.end(JSON.stringify(result)),
      (error: Record<string, unknown>) => {
        response.statusCode = error.code === undefined ? 500 : 400
        response.end(JSON.stringify(Object.fromEntries(ERROR_FIELDS.map((f) => [f, error[f]]))))
      },
    )
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/sql`,
    async close() {
      server.closeAllConnections()
      await new Promise((resolve) => {
        server.close(resolve)
      })
      await pool.end()
    },
  }
}
