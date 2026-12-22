import { Miniflare } from "miniflare"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { AbortError } from "../../src/driver/types.ts"
import { d1Driver } from "../../src/drivers/d1.ts"
import type { D1Binding, D1QueryResult, D1Statement } from "../../src/drivers/d1.ts"
import {
  ConnectionNotSupportedError,
  InvalidParameterError,
  ParameterLimitError,
  ResultDecodeError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { and, placeholder } from "../../src/index.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { bigint, doublePrecision, integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { blob, sqliteDialect } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: integer().primaryKey(),
      name: text(),
      big: bigint(),
      score: doublePrecision(),
      photo: blob(),
    },
  },
})
const connect = (binding: D1Binding) =>
  sumak({ dialect: sqliteDialect(), driver: d1Driver(binding), schema })

const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => expect.unreachable("it resolved"),
    (error: unknown) => error,
  )

interface Mock extends D1Binding {
  readonly log: { sql: string; values: unknown[] }[]
  readonly batches: number[]
}

/** Writes down what is sent; every statement answers `answer`. */
function mock(answer: Partial<D1QueryResult> = {}): Mock {
  const log: Mock["log"] = []
  const batches: number[] = []
  const result = { results: [], meta: {}, ...answer }
  const statement = (sql: string, values: unknown[]): D1Statement => {
    const send = async () => {
      log.push({ sql, values })
      return result
    }
    return { bind: (...given) => statement(sql, given), all: send, run: send }
  }
  return {
    log,
    batches,
    prepare: (sql) => statement(sql, []),
    async batch(statements) {
      batches.push(statements.length)
      return Promise.all(statements.map((s) => s.run()))
    },
  }
}

describe("what d1Driver refuses at the call", () => {
  it.each([
    ["db.transaction()", (db: ReturnType<typeof connect>) => db.transaction(async () => {})],
    ["db.startTransaction()", (db: ReturnType<typeof connect>) => db.startTransaction()],
  ])("%s, naming db.batch()", async (_name, attempt) => {
    const binding = mock()
    const error = await rejection(attempt(connect(binding)))
    expect(error).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(error).toMatchObject({ driver: "d1Driver", feature: "transactions" })
    expect((error as Error).message).toContain("db.batch()")
    expect(binding.log).toEqual([])
  })

  it("db.connection()", async () => {
    const error = await rejection(connect(mock()).connection(async () => {}))
    expect(error).toBeInstanceOf(ConnectionNotSupportedError)
  })

  it("anything once the signal has fired", async () => {
    const binding = mock()
    const query = connect(binding).selectFrom("users").select("id")
    const error = await rejection(query.many({ signal: AbortSignal.abort() }))
    expect(error).toBeInstanceOf(AbortError)
    expect(binding.log).toEqual([])
  })

  it("a time limit on a statement", async () => {
    const binding = mock()
    const query = connect(binding).selectFrom("users").select("id")
    const error = await rejection(query.many({ timeoutMs: 100 }))
    expect(error).toMatchObject({ driver: "d1Driver", feature: "timeoutMs" })
    expect(binding.log).toEqual([])
  })

  it("a stream", async () => {
    const binding = mock()
    const query = connect(binding).selectFrom("users").select("id")
    const read = async () => {
      for await (const _ of query.stream()) break
    }
    expect(await rejection(read())).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(binding.log).toEqual([])
  })

  it("a statement with more than 100 parameters", async () => {
    const binding = mock()
    const db = connect(binding)
    const ids = (count: number) =>
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.id.in(Array.from({ length: count }, (_, i) => i)))
    expect(() => ids(101).toSQL()).toThrow(ParameterLimitError)
    await ids(100).many()
    expect(binding.log.map(({ values }) => values.length)).toEqual([100])
  })
})

describe("a signal that fires while D1 works", () => {
  type Db = ReturnType<typeof connect>
  type Options = { signal: AbortSignal }
  const one = { sql: "SELECT 1", params: [] }

  it.each<[string, (db: Db, options: Options) => Promise<unknown>]>([
    ["a query", (db, options) => db.executeCompiled(one, options)],
    ["a write", (db, options) => db.executeCompiledNoRows(one, options)],
    ["a batch", (db, options) => db.batch([db.selectFrom("users").select("id")], options)],
  ])("rejects %s at once", async (_name, attempt) => {
    const controller = new AbortController()
    let sent = 0
    const never = (): Promise<never> => {
      sent++
      queueMicrotask(() => controller.abort())
      return new Promise(() => {})
    }
    const statement: D1Statement = { bind: () => statement, all: never, run: never }
    const db = connect({ prepare: () => statement, batch: never })
    const error = await rejection(attempt(db, { signal: controller.signal }))
    expect(error).toBeInstanceOf(AbortError)
    expect(sent).toBe(1)
  })
})

describe("integers of d1Driver", () => {
  it("sends a bigint a number holds as a number", async () => {
    const binding = mock()
    await connect(binding).insertInto("users").values({ id: 1, big: 9007199254740991n }).exec()
    expect(binding.log[0]!.values).toEqual([1, 9007199254740991])
  })

  it("does the same for a compiled query and a template, and leaves digits in a text alone", async () => {
    const binding = mock()
    const db = connect(binding)
    const byBig = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => and(users.big.eq(placeholder("big")), users.name.eq("42")))
      .toCompiled<{ big: bigint }>()
    await byBig.many({ big: 7n })
    await db.raw`SELECT ${8n} AS n`.many()
    expect(binding.log.map(({ values }) => values)).toEqual([[7, "42"], [8]])
    expect(await rejection(byBig.many({ big: 9007199254740992n }))).toBeInstanceOf(
      InvalidParameterError,
    )
    expect(binding.log).toHaveLength(2)
  })

  it("refuses a larger one, and with it the whole batch", async () => {
    const binding = mock()
    const db = connect(binding)
    const add = (id: number, big: bigint) => db.insertInto("users").values({ id, big })
    const alone = await rejection(add(1, -9007199254740992n).exec())
    expect(alone).toBeInstanceOf(InvalidParameterError)
    expect(alone).toMatchObject({ position: 2 })
    const batched = await rejection(db.batch([add(1, 1n), add(2, 9007199254740992n)]))
    expect(batched).toBeInstanceOf(InvalidParameterError)
    expect(binding.log).toEqual([])
  })

  it("rejects a rounded integer in a result with a bigint column", async () => {
    const db = connect(mock({ results: [{ id: 1, big: 9007199254740992 }] }))
    const error = await rejection(db.selectFrom("users").select("id", "big").many())
    expect(error).toBeInstanceOf(ResultDecodeError)
    expect(error).toMatchObject({ codec: "bigint", column: "big" })
  })

  it("reads bigints that are exact, next to a real past 64 bits", async () => {
    const db = connect(mock({ results: [{ big: -9007199254740991, score: 1e300 }] }))
    expect(await db.selectFrom("users").select("big", "score").many()).toEqual([
      { big: -9007199254740991n, score: 1e300 },
    ])
  })

  it("leaves out an insertId that is rounded", async () => {
    const insert = (id: number) =>
      connect(mock({ meta: { changes: 1, last_row_id: id } }))
        .insertInto("users")
        .values({ id: 1, name: "a" })
        .exec()
    expect(await insert(7)).toEqual({ affected: 1, insertId: 7 })
    expect(await insert(9007199254740992)).toEqual({ affected: 1 })
  })
})

describe("d1Driver on D1", () => {
  let miniflare: Miniflare
  let binding: D1Binding

  beforeAll(async () => {
    miniflare = new Miniflare({
      workers: [
        {
          config: {
            name: "d1",
            compatibilityDate: "2026-07-01",
            manifest: {
              mainModule: "worker.mjs",
              modules: { "worker.mjs": { type: "esm", contents: "export default { fetch() {} }" } },
            },
            env: { DB: { type: "d1", id: "d1" } },
          },
        },
      ],
    })
    binding = await miniflare.getD1Database("DB")
  }, 60_000)

  afterAll(() => miniflare.dispose())

  beforeEach(async () => {
    await binding.prepare("DROP TABLE IF EXISTS users").run()
    await applyMigration(connect(binding), {}, schema, { transaction: false, lock: false })
  })

  it("stores and reads every type", async () => {
    const db = connect(binding)
    const user = {
      id: 1,
      name: "Ada",
      big: 9007199254740991n,
      score: 0.5,
      photo: new Uint8Array([0, 200]),
    }
    await db.insertInto("users").values(user).exec()
    expect(await db.selectFrom("users").selectAll().one()).toEqual(user)
  })

  it("finds an integer D1 rounded, instead of returning it", async () => {
    await binding.prepare("INSERT INTO users (id, big) VALUES (1, 9007199254740993)").run()
    const error = await rejection(connect(binding).selectFrom("users").select("big").many())
    expect(error).toBeInstanceOf(ResultDecodeError)
  })

  it("has the limit of 100 parameters that the driver declares", async () => {
    const select = (count: number) =>
      binding
        .prepare(
          `SELECT 1 AS n WHERE 1 IN (${Array.from({ length: count }, () => "?").join(", ")})`,
        )
        .bind(...Array.from({ length: count }, () => 1))
        .all()
    expect((await select(100)).results).toEqual([{ n: 1 }])
    await expect(select(101)).rejects.toThrow(/too many SQL variables/)
  })

  it("keeps all of a batch or none of it", async () => {
    const db = connect(binding)
    const add = (id: number) => db.insertInto("users").values({ id, name: "a" })
    const error = await rejection(db.batch([add(1), add(2), add(1)]))
    expect(error).toMatchObject({ kind: "unique" })
    expect(await db.selectFrom("users").select("id").many()).toEqual([])
    const [added, rows] = await db.batch([add(1), db.selectFrom("users").select("id")])
    expect(added).toMatchObject({ affected: 1 })
    expect(rows).toEqual([{ id: 1 }])
  })

  it("splits insertMany() by the limit and keeps it atomic", async () => {
    const db = connect(binding)
    const people = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, name: `p${i}` }))
    const error = await rejection(db.insertMany("users", [...people, people[0]!]).exec())
    expect(error).toMatchObject({ kind: "unique" })
    expect(await db.selectFrom("users").select("id").many()).toEqual([])
    expect(await db.insertMany("users", people).exec()).toMatchObject({ affected: 120 })
  })
})
