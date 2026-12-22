import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { createClient } from "@libsql/client"
import type { Client, IntMode } from "@libsql/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import { libsqlDriver } from "../../src/drivers/libsql.ts"
import type { LibsqlClient, LibsqlResult, LibsqlStatement } from "../../src/drivers/libsql.ts"
import {
  ConnectionNotSupportedError,
  DbError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { sql } from "../../src/index.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { bigint, integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { blob, sqliteDialect } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: integer().primaryKey(), name: text().notNull(), big: bigint() },
    names: { length: integer().notNull(), raw: text() },
  },
})
const connect = (client: LibsqlClient) =>
  sumak({ dialect: sqliteDialect(), driver: libsqlDriver(client), schema })

const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => expect.unreachable("it resolved"),
    (error: unknown) => error,
  )

interface Mock extends LibsqlClient {
  readonly log: string[]
}

/** A client of a server; `tx:` marks what goes through the transaction it hands out. */
function mock(protocol = "http", fail: (sql: string) => unknown = () => undefined): Mock {
  const log: string[] = []
  const answer: LibsqlResult = {
    columns: [],
    rows: [],
    rowsAffected: 0,
    lastInsertRowid: undefined,
  }
  const on = (prefix: string) =>
    async function execute({ sql: text }: LibsqlStatement): Promise<LibsqlResult> {
      log.push(`${prefix}${text}`)
      const error = fail(text)
      if (error !== undefined) throw error
      return answer
    }
  return {
    log,
    protocol,
    execute: on(""),
    async batch(statements, mode) {
      log.push(`batch ${mode}: ${statements.map((s) => s.sql).join("; ")}`)
      return statements.map(() => answer)
    },
    async transaction(mode) {
      log.push(`begin ${mode}`)
      return {
        execute: on("tx: "),
        commit: async () => void log.push("commit"),
        async rollback() {
          log.push("rollback")
          const error = fail("rollback")
          if (error !== undefined) throw error
        },
      }
    },
    close: () => void log.push("close"),
  }
}

const one = { sql: "SELECT 1", params: [] }

describe("libsqlDriver, call by call", () => {
  it.each([
    [undefined, "write"],
    ["IMMEDIATE", "write"],
    ["DEFERRED", "deferred"],
  ] as const)("locking: %s begins the client's %s transaction", async (locking, mode) => {
    const client = mock()
    await connect(client).transaction(
      (trx) => trx.executeCompiled(one),
      locking === undefined ? {} : { locking },
    )
    expect(client.log).toEqual([`begin ${mode}`, "tx: SELECT 1", "commit"])
  })

  it('refuses locking: "EXCLUSIVE" and sends nothing', async () => {
    const client = mock()
    const error = await rejection(
      connect(client).transaction(async () => {}, { locking: "EXCLUSIVE" }),
    )
    expect(error).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(error).toMatchObject({ driver: "libsqlDriver", feature: "locking" })
    expect(client.log).toEqual([])
  })

  it("rolls back when the callback rejects, and keeps the error of a failed rollback", async () => {
    const failed = new Error("connection lost")
    const client = mock("http", (text) => (text === "rollback" ? failed : undefined))
    const cause = new Error("no")
    const error = await rejection(connect(client).transaction(() => Promise.reject(cause)))
    expect(error).toBe(cause)
    const { rollbackError } = error as { rollbackError?: Error }
    expect(rollbackError).toBeInstanceOf(DbError)
    expect(rollbackError!.cause).toBe(failed)
    expect(client.log).toEqual(["begin write", "rollback"])
  })

  it("a signal takes effect between the statements of a transaction", async () => {
    const client = mock()
    const controller = new AbortController()
    const run = connect(client).transaction(
      async (trx) => {
        await trx.executeCompiled(one)
        controller.abort()
        await trx.executeCompiled(one)
      },
      { signal: controller.signal },
    )
    expect(await rejection(run)).toBeInstanceOf(AbortError)
    await expect.poll(() => client.log).toEqual(["begin write", "tx: SELECT 1", "rollback"])
  })

  it("a signal ends the wait for a statement at once", async () => {
    const controller = new AbortController()
    const never = (): Promise<never> => {
      queueMicrotask(() => controller.abort())
      return new Promise(() => {})
    }
    const db = connect({ ...mock(), execute: never, batch: never })
    const { signal } = controller
    expect(await rejection(db.executeCompiled(one, { signal }))).toBeInstanceOf(AbortError)
  })

  it("in a transaction the statement a signal gave up on settles before the rollback", async () => {
    const client = mock()
    const controller = new AbortController()
    const answer = Promise.withResolvers<LibsqlResult>()
    const db = connect({
      ...client,
      async transaction(mode) {
        const tx = await client.transaction(mode)
        const execute = (): Promise<LibsqlResult> => {
          queueMicrotask(() => controller.abort())
          return answer.promise
        }
        return { ...tx, execute }
      },
    })
    const caught = Promise.withResolvers<unknown>()
    const run = db.transaction(async (trx) => {
      const { signal } = controller
      caught.resolve(await rejection(trx.executeCompiled(one, { signal })))
    })
    const outcome = rejection(run)
    expect(await caught.promise).toBeInstanceOf(AbortError)
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5)
    })
    expect(client.log).toEqual(["begin write"])
    answer.resolve({ columns: [], rows: [], rowsAffected: 0, lastInsertRowid: undefined })
    expect(await outcome).toBeInstanceOf(AbortError)
    expect(client.log).toEqual(["begin write", "rollback"])
  })

  it("timeoutMs is refused on a statement", async () => {
    const client = mock()
    const query = connect(client).selectFrom("users").select("id")
    const error = await rejection(query.many({ timeoutMs: 100 }))
    expect(error).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(error).toMatchObject({ driver: "libsqlDriver", feature: "timeoutMs" })
    expect(client.log).toEqual([])
  })

  it("refuses a stream", async () => {
    const client = mock()
    const query = connect(client).selectFrom("users").select("id")
    const read = async () => {
      for await (const _ of query.stream()) break
    }
    expect(await rejection(read())).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(client.log).toEqual([])
  })

  it("a call outside the transaction waits for it", async () => {
    const client = mock()
    const db = connect(client)
    const waiting: Promise<unknown>[] = []
    await db.transaction(async (trx) => {
      waiting.push(db.executeCompiled({ sql: "SELECT 2", params: [] }))
      await trx.executeCompiled(one)
    })
    await Promise.all(waiting)
    expect(client.log).toEqual(["begin write", "tx: SELECT 1", "commit", "SELECT 2"])
  })

  it("sends db.batch() as the client's own write batch", async () => {
    const client = mock()
    const db = connect(client)
    await db.batch([
      db.insertInto("users").values({ id: 1, name: "Ada" }),
      db.selectFrom("users").select("id"),
    ])
    expect(client.log).toEqual([
      'batch write: INSERT INTO "users" ("id", "name") VALUES (?, ?); SELECT "id" FROM "users"',
    ])
  })

  it("closes the client with db.close()", async () => {
    const client = mock()
    await connect(client).close()
    expect(client.log).toEqual(["close"])
  })

  it.each(["http", "ws"])("refuses db.connection() on a server (%s)", async (protocol) => {
    const client = mock(protocol)
    const error = await rejection(connect(client).connection((conn) => conn.executeCompiled(one)))
    expect(error).toBeInstanceOf(ConnectionNotSupportedError)
    expect(client.log).toEqual([])
  })

  it("begins a transaction of db.connection() through the client", async () => {
    const client = mock("file")
    await connect(client).connection(async (conn) => {
      await conn.executeCompiled(one)
      await conn.transaction((trx) => trx.executeCompiled(one))
      const trx = await conn.startTransaction()
      await trx.executeCompiled(one)
      await trx.rollback()
    })
    expect(client.log).toEqual([
      "SELECT 1",
      "begin write",
      "tx: SELECT 1",
      "commit",
      "begin write",
      "tx: SELECT 1",
      "rollback",
    ])
  })
})

describe("libsqlDriver on a file", () => {
  let dir: string
  let client: Client
  const open = (intMode?: IntMode): Client =>
    createClient({
      url: pathToFileURL(join(dir, "app.db")).href,
      ...(intMode === undefined ? {} : { intMode }),
    })

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "sumak-libsql-"))
    client = open("bigint")
    await client.execute(
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, big INTEGER)",
    )
    await client.execute("CREATE TABLE names (length INTEGER NOT NULL, raw TEXT)")
  })

  afterEach(() => {
    client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads a column named "length", and small integers as numbers', async () => {
    const db = connect(client)
    await db.insertInto("names").values({ length: 7, raw: "a" }).exec()
    expect(await db.selectFrom("names").selectAll().many()).toEqual([{ length: 7, raw: "a" }])
    expect(
      await db.executeCompiled({ sql: "SELECT 9007199254740993 AS n, 1 AS m", params: [] }),
    ).toEqual([{ n: 9007199254740993n, m: 1 }])
  })

  it("reads a blob as a Uint8Array", async () => {
    const files = defineSchema({ tables: { files: { id: integer().primaryKey(), body: blob() } } })
    const db = sumak({ dialect: sqliteDialect(), driver: libsqlDriver(client), schema: files })
    await applyMigration(db, {}, files)
    await db
      .insertInto("files")
      .values({ id: 1, body: new Uint8Array([0, 200]) })
      .exec()
    await db.insertInto("files").values({ id: 2, body: new Uint8Array() }).exec()
    const found = await db.selectFrom("files").select("body").orderBy("id").many()
    expect(found.map(({ body }) => body instanceof Uint8Array)).toEqual([true, true])
    expect(found.map(({ body }) => [...body!])).toEqual([[0, 200], []])
  })

  it("counts the rows a statement wrote, not those of its triggers", async () => {
    await client.execute(
      "CREATE TRIGGER copy AFTER INSERT ON users BEGIN INSERT INTO names VALUES (new.id, new.name), (0, 'x'); END",
    )
    const db = connect(client)
    const add = (id: number) => db.insertInto("users").values({ id, name: "a" })
    expect(await add(1).exec()).toEqual({ affected: 1, insertId: 1 })
    expect(await add(2).returning("id").exec()).toMatchObject({ affected: 1 })
    expect(await add(1).onConflict(["id"]).doNothing().exec()).toEqual({ affected: 0 })
  })

  it("rejects instead of rounding with the client's default intMode", async () => {
    await connect(client)
      .insertInto("users")
      .values({ id: 1, name: "a", big: 2n ** 53n + 1n })
      .exec()
    const rounding = open()
    try {
      const error = await rejection(connect(rounding).selectFrom("users").select("big").many())
      expect(error).toBeInstanceOf(Error)
    } finally {
      rounding.close()
    }
  })

  it("names the statement a batch failed at and keeps none of it", async () => {
    const db = connect(client)
    const add = (id: number) => db.insertInto("users").values({ id, name: "a" })
    const error = await rejection(db.batch([add(1), add(2), add(1)]))
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ kind: "unique", batchIndex: 2 })
    expect(await db.selectFrom("users").select("id").many()).toEqual([])
  })

  it("keeps a transaction inside db.connection() atomic", async () => {
    const db = connect(client)
    await db.connection(async (conn) => {
      const failed = new Error("no")
      const error = await rejection(
        conn.transaction(async (trx) => {
          await trx.insertInto("users").values({ id: 1, name: "a" }).exec()
          throw failed
        }),
      )
      expect(error).toBe(failed)
      await conn.transaction(async (trx) => {
        await trx.insertInto("users").values({ id: 2, name: "b" }).exec()
      })
    })
    expect(await db.selectFrom("users").select("id").many()).toEqual([{ id: 2 }])
  })

  it("migrates, rebuilds a referenced table and keeps its rows", async () => {
    const team = { id: integer().primaryKey(), name: text() }
    const member = { id: integer().primaryKey(), team: integer().references("teams", "id") }
    const before = defineSchema({ tables: { teams: team, members: member } })
    const after = defineSchema({
      tables: { teams: { ...team, name: text().notNull() }, members: member },
    })
    const db = sumak({ dialect: sqliteDialect(), driver: libsqlDriver(client), schema: after })
    await applyMigration(db, {}, before)
    await db.insertInto("teams").values({ id: 1, name: "a" }).exec()
    await db.insertInto("members").values({ id: 1, team: 1 }).exec()
    await applyMigration(db, before, after, { backfill: { "teams.name": sql`''` } })
    expect(await db.selectFrom("teams").selectAll().many()).toEqual([{ id: 1, name: "a" }])
    expect(await db.selectFrom("members").selectAll().many()).toEqual([{ id: 1, team: 1 }])
    const orphan = await rejection(db.insertInto("members").values({ id: 2, team: 9 }).exec())
    expect(orphan).toMatchObject({ kind: "foreignKey" })
  })
})
