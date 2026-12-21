import { describe, expect, it } from "vitest"

import { mssqlDriver } from "../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { InvalidConfigError } from "../../src/errors.ts"
import { usersDb } from "../driver/recording-driver.ts"

const SET = "SET something"

/** Hands out its idle connection first, as a pool does; `log` names the connection of each text. */
function connections() {
  const log: string[] = []
  const idle: number[] = []
  const destroyed: number[] = []
  let opened = 0
  let failures = 0
  return {
    log,
    destroyed,
    failNext: () => failures++,
    take: () => idle.shift() ?? ++opened,
    give: (id: number, destroy: boolean) => void (destroy ? destroyed : idle).push(id),
    async send(id: number, sql: string) {
      log.push(`${id} ${sql}`)
      await Promise.resolve()
      if (sql === SET && failures > 0) {
        failures--
        throw new Error("refused")
      }
    },
  }
}
type Pool = ReturnType<typeof connections>

const textOf = (q: unknown): string =>
  typeof q === "string" ? q : ((q as { text?: string }).text ?? (q as { sql: string }).sql)

function pgOn(pool: Pool) {
  const clients = new Map<number, object>()
  const clientOf = (id: number) => {
    const client = clients.get(id) ?? {
      query: async (q: unknown) => {
        await pool.send(id, textOf(q))
        return { rows: [], rowCount: 0, command: textOf(q) }
      },
      release: (destroy?: unknown) => pool.give(id, destroy === true),
    }
    clients.set(id, client)
    return client
  }
  const never = async () => {
    throw new Error("sent without a client")
  }
  return usersDb(
    "pg",
    pgDriver({ query: never, connect: async () => clientOf(pool.take()) } as never, {
      init: (client) => client.query(SET),
    }),
  )
}

function mysqlOn(pool: Pool) {
  const cores = new Map<number, object>()
  const never = async () => {
    throw new Error("sent without a connection")
  }
  return usersDb(
    "mysql",
    mysql2Driver(
      {
        query: never,
        async getConnection() {
          const id = pool.take()
          const core = cores.get(id) ?? {}
          cores.set(id, core)
          return {
            connection: core,
            query: async (q: unknown) => {
              await pool.send(id, textOf(q))
              return [[], []]
            },
            release: () => pool.give(id, false),
            destroy: () => pool.give(id, true),
          }
        },
      } as never,
      { init: (connection) => connection.query(SET) },
    ),
  )
}

function mssqlOn(pool: Pool) {
  interface Connection {
    id: number
    hasError?: boolean
  }
  interface Parent {
    acquire(requester: unknown): Promise<Connection>
  }
  const known = new Map<number, Connection>()
  class Request {
    constructor(readonly parent: Parent) {}
    input() {
      return this
    }
    async query(sql: string) {
      const { id } = await this.parent.acquire(this)
      await pool.send(id, sql)
      return { recordset: [], rowsAffected: [0] }
    }
  }
  class Transaction {
    constructor(readonly parent: Parent) {}
    begin = () => new Request(this.parent).query("BEGIN")
    commit = () => new Request(this.parent).query("COMMIT")
    rollback = () => new Request(this.parent).query("ROLLBACK")
    request = () => new Request(this.parent)
  }
  const refused: Parent = {
    acquire: () => Promise.reject(new Error("sent without a connection")),
  }
  return usersDb(
    "mssql",
    mssqlDriver(
      {
        request: () => new Request(refused),
        transaction: () => new Transaction(refused),
        async acquire() {
          const id = pool.take()
          const connection = known.get(id) ?? { id }
          known.set(id, connection)
          return connection
        },
        release: ({ id, hasError }: Connection) => pool.give(id, hasError === true),
      } as never,
      { init: (connection) => connection.request().query(SET) },
    ),
  )
}

describe.each([
  ["pgDriver", pgOn, "BEGIN"],
  ["mysql2Driver", mysqlOn, "START TRANSACTION"],
  ["mssqlDriver", mssqlOn, "BEGIN"],
] as const)("%s({ init })", (_name, open, begin) => {
  const read = (db: ReturnType<typeof open>) => db.selectFrom("users").select("id").many()

  it("runs once on each connection, before its first statement", async () => {
    const pool = connections()
    const db = open(pool)
    await Promise.all([read(db), read(db)])
    await read(db)
    const of = (id: string) => pool.log.filter((l) => l.startsWith(id)).map((l) => l.slice(2))
    expect(pool.log.filter((l) => l.endsWith(SET))).toHaveLength(2)
    expect(of("1")[0]).toBe(SET)
    expect(of("2")[0]).toBe(SET)
  })

  it("runs before BEGIN, outside the transaction", async () => {
    const pool = connections()
    const db = open(pool)
    await db.transaction((trx) => read(trx))
    expect(pool.log[0]).toBe(`1 ${SET}`)
    expect(pool.log[1]).toBe(`1 ${begin}`)
    expect(pool.log).toHaveLength(4)
    await db.connection((conn) => read(conn))
    expect(pool.log).toHaveLength(5)
  })

  it("destroys a connection it fails on, and the next one is set up", async () => {
    const pool = connections()
    const db = open(pool)
    pool.failNext()
    await expect(read(db)).rejects.toMatchObject({ cause: { message: "refused" } })
    expect(pool.destroyed).toEqual([1])
    await read(db)
    expect(pool.log.slice(0, 2)).toEqual([`1 ${SET}`, `2 ${SET}`])
  })
})

describe("init on a single connection", () => {
  it("runs once, before the first statement", async () => {
    const log: string[] = []
    const client = {
      query: async (q: unknown) => {
        log.push(textOf(q))
        return { rows: [], rowCount: 0 }
      },
    }
    const db = usersDb("pg", pgDriver(client, { init: (c) => c.query(SET) }))
    await db.selectFrom("users").select("id").many()
    await db.selectFrom("users").select("id").many()
    expect(log.filter((sql) => sql === SET)).toHaveLength(1)
    expect(log[0]).toBe(SET)
  })
})

describe("mssqlDriver({ init })", () => {
  it("needs a pool that lends its connections", () => {
    const pool = { request: () => ({}), transaction: () => ({}) } as never
    expect(() => mssqlDriver(pool, { init() {} })).toThrow(InvalidConfigError)
  })
})
