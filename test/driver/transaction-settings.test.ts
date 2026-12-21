import { describe, expect, it } from "vitest"

import type { TransactionSettings } from "../../src/driver/settings.ts"
import type { Driver } from "../../src/driver/types.ts"
import { mssqlDriver } from "../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { InvalidArgumentError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockCapabilities } from "../helpers/driver.ts"
import { rejection } from "../helpers/errors.ts"
import { usersDb } from "./recording-driver.ts"

type Sent = [sql: string, params: readonly unknown[]]

const settings = { "app.tenant_id": 7, "app.admin": true } satisfies TransactionSettings

const SET: Record<Exclude<SQLDialect, "sqlite">, Sent[]> = {
  pg: [
    ["SELECT set_config($1, $2, true)", ["app.tenant_id", "7"]],
    ["SELECT set_config($1, $2, true)", ["app.admin", "true"]],
  ],
  mysql: [
    ["SET @app.tenant_id = ?", ["7"]],
    ["SET @app.admin = ?", ["true"]],
  ],
  mssql: [
    ["EXEC sp_set_session_context @key = @p0, @value = @p1", ["app.tenant_id", "7"]],
    ["EXEC sp_set_session_context @key = @p0, @value = @p1", ["app.admin", "true"]],
  ],
}

const UNSET: typeof SET = {
  pg: [],
  mysql: [
    ["SET @app.tenant_id = NULL", []],
    ["SET @app.admin = NULL", []],
  ],
  mssql: [
    ["EXEC sp_set_session_context @key = @p0, @value = NULL", ["app.tenant_id"]],
    ["EXEC sp_set_session_context @key = @p0, @value = NULL", ["app.admin"]],
  ],
}

const verbs = (sent: Sent[]) => sent.map(([sql]) => sql.split(" ")[0])

function single(dialect: SQLDialect, fail?: RegExp) {
  const sent: Sent[] = []
  const record = async (sql: string, params: readonly unknown[]): Promise<void> => {
    sent.push([sql, params])
    if (fail?.test(sql)) throw new Error(`mock fail: ${sql}`)
  }
  const driver: Driver = {
    name: "mock",
    capabilities: mockCapabilities(dialect, { settings: true }),
    connection: "single",
    async query(sql, params) {
      await record(sql, params)
      return []
    },
    async execute(sql, params) {
      await record(sql, params)
      return { affected: 1 }
    },
  }
  return { db: usersDb(dialect, driver), sent }
}

describe.each(["pg", "mysql", "mssql"] as const)("settings on one %s connection", (dialect) => {
  it("are parameters sent after BEGIN, and unset after COMMIT where they outlive it", async () => {
    const { db, sent } = single(dialect)
    await db.transaction((trx) => trx.insertInto("users").values({ name: "a" }).exec(), {
      settings,
    })
    expect(sent.slice(1, 3)).toEqual(SET[dialect])
    expect(verbs(sent.slice(3, 5))).toEqual(["INSERT", "COMMIT"])
    expect(sent.slice(5)).toEqual(UNSET[dialect])
  })

  it("are unset after ROLLBACK", async () => {
    const { db, sent } = single(dialect)
    await rejection(db.transaction(() => Promise.reject(new Error("no")), { settings }))
    expect(sent.slice(1, 3)).toEqual(SET[dialect])
    expect(verbs(sent.slice(3, 4))).toEqual(["ROLLBACK"])
    expect(sent.slice(4)).toEqual(UNSET[dialect])
  })

  it("a setting the database refuses rolls back without running the callback", async () => {
    const { db, sent } = single(dialect, /set_config|= \?$|@value = @p1$/)
    let ran = false
    const run = db.transaction(async () => void (ran = true), { settings })
    expect(await rejection(run)).toMatchObject({ sql: SET[dialect][0]![0] })
    expect(ran).toBe(false)
    expect(verbs(sent.slice(2, 3))).toEqual(["ROLLBACK"])
    expect(sent.slice(3)).toEqual(UNSET[dialect])
  })
})

describe("what settings accept", () => {
  it("strings, finite numbers, booleans and bigints", async () => {
    const { db, sent } = single("pg")
    await db.transaction(async () => {}, {
      settings: { "a.s": "it's", "a.n": -1.5, "a.b": false, "a.i": 9007199254740993n },
    })
    expect(sent.slice(1, -1).map(([, params]) => params[1])).toEqual([
      "it's",
      "-1.5",
      "false",
      "9007199254740993",
    ])
  })

  it.each([
    "tenant",
    "App.tenant",
    "app.tenant-id",
    "app.",
    ".x",
    "a.b.c",
    "app.x = 1; DROP TABLE users; --",
    "app.x\n",
  ])("refuses the name %j before anything is sent", async (name) => {
    for (const dialect of ["pg", "mysql", "mssql"] as const) {
      const { db, sent } = single(dialect)
      const error = await rejection(db.transaction(async () => {}, { settings: { [name]: "1" } }))
      expect(error).toBeInstanceOf(InvalidArgumentError)
      expect(sent).toEqual([])
    }
  })

  it.each([null, undefined, Number.NaN, Infinity, {}, [], new Date(0)])(
    "refuses the value %s before anything is sent",
    async (value) => {
      const { db, sent } = single("mysql")
      const run = db.transaction(async () => {}, { settings: { "app.x": value as never } })
      expect(await rejection(run)).toBeInstanceOf(InvalidArgumentError)
      expect(sent).toEqual([])
    },
  )

  it("throws on SQLite, which has no session settings", async () => {
    const { db, sent } = single("sqlite")
    const error = await rejection(db.transaction(async () => {}, { settings }))
    expect(error).toBeInstanceOf(UnsupportedDialectFeatureError)
    expect(sent).toEqual([])
  })

  it("startTransaction() takes them too", async () => {
    const { db, sent } = single("pg")
    const trx = await db.startTransaction({ settings })
    expect(sent.slice(1)).toEqual(SET.pg)
    await trx.rollback()
  })
})

interface Conn {
  id: number
  hasError?: boolean
}

describe("settings through the shipped pools", () => {
  function pool(fail?: RegExp) {
    const sent: Sent[] = []
    const ends: string[] = []
    const query = async (given: string | { text?: string; sql?: string }, values?: unknown[]) => {
      const sql = typeof given === "string" ? given : (given.text ?? given.sql)!
      const params = values ?? (given as { values?: unknown[] }).values ?? []
      sent.push([sql, params])
      if (fail?.test(sql)) throw new Error(`mock fail: ${sql}`)
      return { rows: [], rowCount: 0, command: sql }
    }
    const client = {
      query,
      release: (error?: unknown) => void ends.push(error ? "destroyed" : "released"),
      destroy: () => void ends.push("destroyed"),
    }
    return { sent, ends, pool: { query, connect: async () => client } as never, client }
  }

  it("pg: inside BEGIN and COMMIT of the checked-out client", async () => {
    const { sent, ends, pool: given } = pool()
    await usersDb("pg", pgDriver(given)).transaction(async () => {}, { settings })
    expect(sent).toEqual([["BEGIN", []], ...SET.pg, ["COMMIT", []]])
    expect(ends).toEqual(["released"])
  })

  function mysqlPool(fail?: RegExp) {
    const made = pool(fail)
    const query = async (given: never, values?: never) => {
      await made.client.query(given, values)
      return [[], []]
    }
    const getConnection = async () => ({ ...made.client, query })
    return { ...made, pool: { query, getConnection } as never }
  }

  it("mysql2: unset before the connection is released", async () => {
    const { sent, ends, pool: given } = mysqlPool()
    const db = usersDb("mysql", mysql2Driver(given))
    await db.transaction(async () => {}, { settings })
    await rejection(db.transaction(() => Promise.reject(new Error("no")), { settings }))
    expect(sent).toEqual([
      ["START TRANSACTION", []],
      ...SET.mysql,
      ["COMMIT", []],
      ...UNSET.mysql,
      ["START TRANSACTION", []],
      ...SET.mysql,
      ["ROLLBACK", []],
      ...UNSET.mysql,
    ])
    expect(ends).toEqual(["released", "released"])
  })

  it("mysql2: a connection that kept a setting is destroyed, the result stays", async () => {
    const { ends, pool: given } = mysqlPool(/= NULL$/)
    const db = usersDb("mysql", mysql2Driver(given))
    expect(await db.transaction(async () => 7, { settings })).toBe(7)
    expect(await db.connection((conn) => conn.transaction(async () => 8, { settings }))).toBe(8)
    expect(ends).toEqual(["destroyed", "destroyed"])
  })

  function mssqlPool(fail?: RegExp) {
    const sent: [connection: number, ...Sent][] = []
    const ends: string[] = []
    interface Parent {
      acquire(requester: unknown, callback?: (error: unknown, conn?: unknown) => void): unknown
      release(connection: unknown): unknown
    }
    class Request {
      readonly params: unknown[] = []
      constructor(readonly parent: Parent) {}
      input(_name: string, value: unknown) {
        this.params.push(value)
        return this
      }
      async query(sql: string) {
        const conn = (await this.parent.acquire(this)) as Conn
        sent.push([conn.id, sql, this.params])
        this.parent.release(conn)
        if (fail?.test(sql)) throw new Error(`mock fail: ${sql}`)
        return { recordset: [], rowsAffected: [0] }
      }
      batch(sql: string) {
        return this.query(sql)
      }
    }
    // Like the package: takes a connection in begin() and gives it back in commit() / rollback().
    class Transaction {
      conn: Conn | undefined
      constructor(readonly parent: Parent) {}
      async begin() {
        this.conn = await new Promise<Conn>((resolve) => {
          this.parent.acquire(this, (_error, conn) => resolve(conn as Conn))
        })
        sent.push([this.conn.id, "BEGIN", []])
      }
      async #end(sql: string) {
        sent.push([this.conn!.id, sql, []])
        this.parent.release(this.conn)
      }
      commit() {
        return this.#end("COMMIT")
      }
      rollback() {
        return this.#end("ROLLBACK")
      }
      request() {
        return new Request({ acquire: async () => this.conn, release: () => {} })
      }
    }
    let connections = 0
    const given = {
      request: () => new Request(given as never),
      transaction: () => new Transaction(given as never),
      acquire: async (): Promise<unknown> => ({ id: ++connections }),
      release: (conn: unknown) =>
        void ends.push((conn as Conn).hasError ? "destroyed" : "released"),
    }
    return { sent, ends, given }
  }

  it("mssql: set and unset on the connection of the transaction, released once", async () => {
    const { sent, ends, given } = mssqlPool()
    const db = usersDb("mssql", mssqlDriver(given as never))
    await db.transaction((trx) => trx.executeCompiled({ sql: "SELECT 1", params: [] }), {
      settings,
    })
    expect(sent).toEqual(
      [["BEGIN", []], ...SET.mssql, ["SELECT 1", []], ["COMMIT", []], ...UNSET.mssql].map(
        (entry) => [1, ...entry],
      ),
    )
    expect(ends).toEqual(["released"])

    await rejection(db.transaction(() => Promise.reject(new Error("no")), { settings }))
    expect(sent.slice(-3)).toEqual([["ROLLBACK", []], ...UNSET.mssql].map((entry) => [2, ...entry]))
    expect(ends).toEqual(["released", "released"])
  })

  it("mssql: a connection that kept a setting is destroyed", async () => {
    const { ends, given } = mssqlPool(/= NULL$/)
    const db = usersDb("mssql", mssqlDriver(given as never))
    expect(await db.transaction(async () => 7, { settings })).toBe(7)
    expect(ends).toEqual(["destroyed"])
  })

  it("mssql: refused on a pool that cannot lend a connection", async () => {
    const { given, sent } = mssqlPool()
    const { request, transaction } = given
    const db = usersDb("mssql", mssqlDriver({ request, transaction } as never))
    expect(await rejection(db.transaction(async () => {}, { settings }))).toMatchObject({
      feature: "settings",
    })
    expect(sent).toEqual([])
  })
})
