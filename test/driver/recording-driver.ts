import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver, OnQueryListener } from "../../src/driver/types.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})

const dialects: Record<SQLDialect, () => Dialect> = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: sqliteDialect,
  mssql: mssqlDialect,
}

/** A driver without a name is a mock: it gets the capabilities its methods stand for. */
export function usersDb(
  dialect: SQLDialect,
  given: Omit<Driver, "capabilities">,
  onQuery?: OnQueryListener,
) {
  const driver = given && given.name === undefined ? mockDriver(dialect, given) : (given as Driver)
  return sumak({ dialect: dialects[dialect](), driver, schema, ...(onQuery ? { onQuery } : {}) })
}

/** A driver that records the statements it receives; `failOn` makes matching ones reject. */
export function recordingDriver(
  connection?: "single" | "pooled",
  failOn?: (sql: string) => boolean,
  dialect: SQLDialect = "pg",
): Driver & { sql: string[] } {
  const sql: string[] = []
  const record = (text: string): void => {
    sql.push(text)
    if (failOn?.(text)) throw new Error(`mock fail: ${text}`)
  }
  return mockDriver(dialect, {
    sql,
    ...(connection ? { connection } : {}),
    async query(text) {
      record(text)
      return []
    },
    async execute(text) {
      record(text)
      return { affected: 1 }
    },
  })
}

interface MockClient {
  id: number
  released: unknown[]
}

/**
 * A `pg.Pool`-shaped mock. Each `connect()` hands out a new client; `log` holds what every client
 * received. Statements matching `hold` stay in flight until `settle()`.
 */
export function mockPgPool(opts: { hold?: RegExp; failOn?: RegExp; commitCommand?: string } = {}) {
  const log: { client: number; sql: string }[] = []
  const clients: MockClient[] = []
  const held: (() => void)[] = []
  const send = (client: number, text: string) => {
    log.push({ client, sql: text })
    if (opts.failOn?.test(text)) return Promise.reject(new Error(`mock fail: ${text}`))
    const result = {
      rows: [] as Record<string, unknown>[],
      rowCount: 0,
      command: text === "COMMIT" ? (opts.commitCommand ?? "COMMIT") : text.split(" ")[0]!,
    }
    if (!opts.hold?.test(text)) return Promise.resolve(result)
    return new Promise<typeof result>((resolve) => {
      held.push(() => resolve(result))
    })
  }
  const textOf = (q: string | { text: string }): string => (typeof q === "string" ? q : q.text)
  return {
    log,
    clients,
    sql: () => log.map((l) => l.sql),
    settle: () => {
      for (const resolve of held.splice(0)) resolve()
    },
    query: (q: string | { text: string }) => send(0, textOf(q)),
    async connect() {
      const client: MockClient = { id: clients.length + 1, released: [] }
      clients.push(client)
      return {
        query: (q: string | { text: string }) => send(client.id, textOf(q)),
        release: (err?: Error | boolean) => {
          client.released.push(err)
        },
      }
    },
  }
}

export const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
