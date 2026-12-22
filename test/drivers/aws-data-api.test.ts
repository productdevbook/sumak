import { describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import { dataApiDriver } from "../../src/drivers/aws-data-api.ts"
import type {
  DataApiCallOptions,
  DataApiClient,
  DataApiResult,
  DataApiStatement,
} from "../../src/drivers/aws-data-api.ts"
import {
  ConnectionNotSupportedError,
  QueryTimeoutError,
  ResultDecodeError,
  TransactionRolledBackError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { tick, usersDb } from "../driver/recording-driver.ts"
import { exception } from "../helpers/data-api.ts"

type Answer = (
  input: DataApiStatement,
  options: DataApiCallOptions | undefined,
) => DataApiResult | Promise<DataApiResult>

const target = { resourceArn: "cluster", secretArn: "secret" }

/** The driver in front of a client that answers with `answer` and keeps what it was called with. */
function open(answer: Answer = () => ({}), over: Partial<DataApiClient> = {}) {
  const sent: DataApiStatement[] = []
  const calls: [string, unknown][] = []
  const options: (DataApiCallOptions | undefined)[] = []
  const client: DataApiClient = {
    async executeStatement(input, given) {
      sent.push(input)
      calls.push(["execute", input.sql])
      options.push(given)
      return answer(input, given)
    },
    async beginTransaction(input) {
      calls.push(["begin", input])
      return { transactionId: "t1" }
    },
    async commitTransaction(input) {
      calls.push(["commit", input])
    },
    async rollbackTransaction(input) {
      calls.push(["rollback", input])
    },
    ...over,
  }
  const driver = dataApiDriver(client, { ...target, database: "app" })
  return { driver, db: usersDb("pg", driver), sent, calls, options }
}

const names = (calls: readonly [string, unknown][]) => calls.map(([name]) => name)
const never = () => new Promise<DataApiResult>(() => {})

describe("dataApiDriver sends", () => {
  it("named parameters, cast to the type of their column", async () => {
    const { db, sent } = open()
    await db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(1).and(users.name.eq("Ada")))
      .limit(5)
      .many()
    expect(sent).toEqual([
      {
        ...target,
        database: "app",
        sql: 'SELECT "id" FROM "users" WHERE (("id" = :p1::int4) AND ("name" = :p2::text)) LIMIT CAST(:p3 AS integer)',
        parameters: [
          { name: "p1", value: { longValue: 1 } },
          { name: "p2", value: { stringValue: "Ada" } },
          { name: "p3", value: { longValue: 5 } },
        ],
        includeResultMetadata: true,
        resultSetOptions: { decimalReturnType: "STRING", longReturnType: "STRING" },
      },
    ])
  })

  it.each<[unknown, object, string]>([
    [null, { isNull: true }, ":p1"],
    [true, { booleanValue: true }, ":p1"],
    ["x", { stringValue: "x" }, ":p1"],
    [7, { longValue: 7 }, "CAST(:p1 AS integer)"],
    [2 ** 40, { longValue: 2 ** 40 }, "CAST(:p1 AS bigint)"],
    [0.1, { stringValue: "0.1" }, "CAST(:p1 AS numeric)"],
    [Number.NaN, { stringValue: "NaN" }, "CAST(:p1 AS float8)"],
    [9007199254740993n, { stringValue: "9007199254740993" }, "CAST(:p1 AS bigint)"],
    [
      new Date("2026-01-02T03:04:05Z"),
      { stringValue: "2026-01-02T03:04:05.000Z" },
      "CAST(:p1 AS timestamptz)",
    ],
    [new Uint8Array([1, 2]), { blobValue: new Uint8Array([1, 2]) }, ":p1"],
    [[1, null], { stringValue: '{"1",NULL}' }, "CAST(:p1 AS integer[])"],
    [[1, 1.5], { stringValue: '{"1","1.5"}' }, "CAST(:p1 AS numeric[])"],
    [["a"], { stringValue: '{"a"}' }, "CAST(:p1 AS text[])"],
    [[], { stringValue: "{}" }, "CAST(:p1 AS text[])"],
    [[[true], [false]], { stringValue: '{{"true"},{"false"}}' }, "CAST(:p1 AS boolean[])"],
    [{ a: 1 }, { stringValue: '{"a":1}' }, "CAST(:p1 AS jsonb)"],
  ])("%o without a column as the type of its literal", async (value, field, sql) => {
    const { driver, sent } = open()
    await driver.query("SELECT $1", [value])
    expect(sent[0]!.sql).toBe(`SELECT ${sql}`)
    expect(sent[0]!.parameters).toEqual([{ name: "p1", value: field }])
  })

  it("only the parameters of the text, not what looks like one", async () => {
    const { driver, sent } = open()
    const quoted = `'it''s $1' || "a$1" || E'\\'$1' || $$ $1 $$ || $x$ $1 $x$ || col$1 /* $1 */`
    await driver.query(`SELECT ${quoted}, $1::uuid, $2, $1 -- $1`, ["a", "b"])
    expect(sent[0]!.sql).toBe(`SELECT ${quoted}, :p1::uuid, :p2, :p1 -- $1`)
  })

  it("no database that was not given", async () => {
    const sent: DataApiStatement[] = []
    const answer = async (input: DataApiStatement) => {
      sent.push(input)
      return {}
    }
    const client = { executeStatement: answer } as unknown as DataApiClient
    await dataApiDriver(client, target).execute("SELECT 1", [])
    expect(sent[0]).not.toHaveProperty("database")
  })
})

describe("dataApiDriver reads", () => {
  const read = async (typeName: string, field: object) => {
    const { driver } = open(() => ({
      records: [[field]],
      columnMetadata: [{ name: "x", label: "value", typeName }],
    }))
    const [row] = await driver.query("SELECT 1", [])
    return row!.value
  }

  it.each<[string, object, unknown]>([
    ["int4", { stringValue: "5" }, 5],
    ["serial", { longValue: 5 }, 5],
    ["int8", { stringValue: "9007199254740993" }, "9007199254740993"],
    ["int8", { longValue: 5 }, "5"],
    ["numeric", { stringValue: "1.10" }, "1.10"],
    ["float8", { doubleValue: 0.5 }, 0.5],
    ["bool", { booleanValue: false }, false],
    ["text", { stringValue: "5" }, "5"],
    ["text", { isNull: true }, null],
    ["jsonb", { stringValue: '{"a":[1]}' }, { a: [1] }],
    ["bytea", { blobValue: new Uint8Array([7]) }, new Uint8Array([7])],
    ["date", { stringValue: "2026-01-02" }, "2026-01-02"],
    ["timestamp", { stringValue: "2026-01-02 03:04:05" }, "2026-01-02 03:04:05"],
    [
      "timestamptz",
      { stringValue: "2026-01-02 03:04:05.678" },
      new Date("2026-01-02T03:04:05.678Z"),
    ],
    ["timestamptz", { stringValue: "2026-01-02 03:04:05+03" }, new Date("2026-01-02T00:04:05Z")],
    ["timestamptz", { stringValue: "infinity" }, "infinity"],
    ["_int4", { arrayValue: { longValues: [1, null] } }, [1, null]],
    ["_int8", { arrayValue: { longValues: [1] } }, ["1"]],
    ["_text", { arrayValue: {} }, []],
    [
      "_int4",
      { arrayValue: { arrayValues: [{ longValues: [1] }, { longValues: [2] }] } },
      [[1], [2]],
    ],
  ])("%s %o", async (typeName, field, expected) => {
    expect(await read(typeName, field)).toEqual(expected)
  })

  it("no integer the client has rounded", async () => {
    await expect(read("int8", { longValue: 2 ** 60 })).rejects.toBeInstanceOf(ResultDecodeError)
  })

  it("the count of a write, and the rows of one with RETURNING", async () => {
    const plain = open(() => ({ numberOfRecordsUpdated: 3 }))
    expect(await plain.driver.execute("DELETE FROM users", [])).toEqual({ affected: 3 })
    const returning = open(() => ({
      numberOfRecordsUpdated: 0,
      records: [[{ longValue: 1 }], [{ longValue: 2 }]],
    }))
    expect(await returning.driver.execute("DELETE", [])).toEqual({ affected: 2 })
    expect(await open().driver.execute("CREATE TABLE t ()", [])).toEqual({ affected: 0 })
  })
})

describe("a transaction of dataApiDriver", () => {
  const end = { ...target, transactionId: "t1" }

  it("sends its options and settings first, and every statement with its id", async () => {
    const { db, sent, calls } = open()
    await db.transaction((trx) => trx.selectFrom("users").select("id").many(), {
      isolation: "SERIALIZABLE",
      readOnly: true,
      settings: { "app.tenant_id": 7 },
    })
    expect(calls).toEqual([
      ["begin", { ...target, database: "app" }],
      ["execute", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE READ ONLY"],
      ["execute", "SELECT set_config(:p1, :p2, true)"],
      ["execute", 'SELECT "id" FROM "users"'],
      ["commit", end],
    ])
    expect(sent.map((input) => input.transactionId)).toEqual(["t1", "t1", "t1"])
  })

  it("rolls back when the callback throws", async () => {
    const { db, calls } = open()
    const thrown = new Error("no")
    const run = db.transaction(async () => {
      throw thrown
    })
    await expect(run).rejects.toBe(thrown)
    expect(calls.at(-1)).toEqual(["rollback", end])
  })

  it("a failed ROLLBACK keeps the thrown error", async () => {
    const lost = new Error("lost")
    const { db } = open(undefined, { rollbackTransaction: () => Promise.reject(lost) })
    const thrown = new Error("no")
    const run = db.transaction(async () => {
      throw thrown
    })
    await expect(run).rejects.toBe(thrown)
    expect(thrown).toHaveProperty("rollbackError")
  })

  it("does not commit after a statement failed, which has ended it in the service", async () => {
    const { db, calls } = open(() => {
      throw exception("DatabaseErrorException", "ERROR: no; SQLState: 42P01")
    })
    const run = db.transaction(async (trx) => {
      await trx
        .selectFrom("users")
        .select("id")
        .many()
        .catch(() => {})
    })
    await expect(run).rejects.toBeInstanceOf(TransactionRolledBackError)
    expect(names(calls)).toEqual(["begin", "execute", "rollback"])
  })

  it("rejects at once, and rolls back when the statement has ended", async () => {
    const held: { finish?: (result: DataApiResult) => void } = {}
    const { db, calls, options } = open(
      () =>
        new Promise((resolve) => {
          held.finish = resolve
        }),
    )
    const controller = new AbortController()
    const run = db
      .transaction((trx) => trx.selectFrom("users").select("id").many(), {
        signal: controller.signal,
      })
      .catch((error: unknown) => error)
    await tick()
    controller.abort()
    expect(await run).toBeInstanceOf(AbortError)
    expect(options).toEqual([{}])
    expect(names(calls)).toEqual(["begin", "execute"])
    held.finish!({})
    await tick()
    expect(names(calls)).toEqual(["begin", "execute", "rollback"])
  })

  it("waits for a statement that was given up on before it sends the next", async () => {
    const held: ((result: DataApiResult) => void)[] = []
    const { db, calls } = open(() => new Promise((resolve) => held.push(resolve)))
    const run = db.transaction(async (trx) => {
      const read = trx.selectFrom("users").select("id")
      await expect(read.many({ timeoutMs: 5 })).rejects.toBeInstanceOf(QueryTimeoutError)
      await expect(read.many({ timeoutMs: 5 })).rejects.toBeInstanceOf(QueryTimeoutError)
      await read.limit(1).many()
    })
    const ended = expect(run).rejects.toBeInstanceOf(QueryTimeoutError)
    await tick(60)
    expect(names(calls)).toEqual(["begin", "execute"])
    held[0]!({})
    await tick()
    expect(names(calls)).toEqual(["begin", "execute", "execute"])
    expect(calls[2]![1]).toContain("LIMIT")
    held[1]!({})
    await ended
    expect(names(calls)).toEqual(["begin", "execute", "execute", "rollback"])
  })

  it("ends one that began after its signal fired", async () => {
    const held: { begin?: (started: { transactionId: string }) => void } = {}
    const { db, calls } = open(undefined, {
      beginTransaction: () =>
        new Promise((resolve) => {
          held.begin = resolve
        }),
    })
    const controller = new AbortController()
    const run = db
      .transaction(async () => {}, { signal: controller.signal })
      .catch((error: unknown) => error)
    await tick()
    controller.abort()
    expect(await run).toBeInstanceOf(AbortError)
    held.begin!({ transactionId: "t1" })
    await tick()
    expect(calls).toEqual([["rollback", end]])
  })
})

describe("an error of the Data API", () => {
  const failure = async (error: Error) => {
    const { db } = open(() => {
      throw error
    })
    return db
      .insertInto("users")
      .values({ name: "Ada" })
      .exec()
      .catch((thrown: unknown) => thrown)
  }
  const refused = (message: string) => exception("DatabaseErrorException", message)

  it.each([
    [
      'ERROR: duplicate key value violates unique constraint "users_name_key"\n  Detail: Key (name)=(table "x") already exists.; SQLState: 23505',
      { kind: "unique", nativeCode: "23505", constraint: "users_name_key", columns: ["name"] },
    ],
    [
      'ERROR: null value in column "name" of relation "users" violates not-null constraint\n  Detail: Failing row contains (1, null).; SQLState: 23502',
      { kind: "notNull", nativeCode: "23502", table: "users", columns: ["name"] },
    ],
    [
      'ERROR: update or delete on table "users" violates foreign key constraint "posts_user" on table "posts"; SQLState: 23503',
      { kind: "foreignKey", constraint: "posts_user", table: "posts" },
    ],
    ["ERROR: could not serialize access; SQLState: 40001", { kind: "serialization" }],
  ])("%s", async (message, expected) => {
    const cause = refused(message)
    expect(await failure(cause)).toMatchObject({ ...expected, cause })
  })

  it("of the service itself is a lost connection where it is one", async () => {
    const resuming = exception("DatabaseResumingException", "the instance is resuming")
    expect(await failure(resuming)).toMatchObject({ kind: "connection", nativeCode: "57P03" })
    const reset = Object.assign(new Error("reset"), { code: "ECONNRESET" })
    expect(await failure(reset)).toMatchObject({ kind: "connection", nativeCode: "ECONNRESET" })
    const denied = exception("AccessDeniedException", "not authorized")
    expect(await failure(denied)).toMatchObject({ kind: "unknown", cause: denied })
  })
})

describe("dataApiDriver and a signal", () => {
  it("sends nothing once it has fired", async () => {
    const { driver, calls } = open()
    const signal = AbortSignal.abort()
    await expect(driver.query("SELECT 1", [], { signal })).rejects.toBeInstanceOf(AbortError)
    await expect(driver.execute("SELECT 1", [], { signal })).rejects.toBeInstanceOf(AbortError)
    await expect(driver.transaction!(async () => {}, { signal })).rejects.toBeInstanceOf(AbortError)
    expect(calls).toEqual([])
  })

  it("rejects at once and ends the request", async () => {
    const { db, options } = open(never)
    const controller = new AbortController()
    const call = db
      .selectFrom("users")
      .select("id")
      .many({ signal: controller.signal })
      .catch((error: unknown) => error)
    await tick()
    controller.abort()
    expect(await call).toBeInstanceOf(AbortError)
    expect(options[0]!.abortSignal!.aborted).toBe(true)
  })

  it("does the same for a time limit", async () => {
    const { db, options } = open(never)
    const read = db.selectFrom("users").select("id")
    await expect(read.many({ timeoutMs: 10 })).rejects.toBeInstanceOf(QueryTimeoutError)
    expect(options[0]!.abortSignal!.aborted).toBe(true)
  })
})

describe("dataApiDriver refuses, and sends nothing for,", () => {
  it("a stream", async () => {
    const { db, calls } = open()
    const reading = async () => {
      for await (const _ of db.selectFrom("users").select("id").stream()) break
    }
    await expect(reading()).rejects.toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(calls).toEqual([])
  })

  it("a connection of its own", async () => {
    const { db, calls } = open()
    const pinned = db.connection((conn) => conn.selectFrom("users").select("id").many())
    await expect(pinned).rejects.toBeInstanceOf(ConnectionNotSupportedError)
    expect(calls).toEqual([])
  })

  it("a savepoint", async () => {
    const { db, calls } = open()
    const nested = db.transaction((trx) => trx.transaction(async () => {}))
    await expect(nested).rejects.toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(names(calls)).toEqual(["begin", "rollback"])
  })
})

it("db.close() destroys the client", async () => {
  let destroyed = 0
  const { db } = open(undefined, {
    destroy() {
      destroyed++
    },
  })
  await db.close()
  expect(destroyed).toBe(1)
})
