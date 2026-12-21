import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver, DriverCallOptions, DriverCapabilities } from "../../src/driver/types.ts"
import { AbortError, withSignal } from "../../src/driver/types.ts"
import {
  DbError,
  InvalidConfigError,
  QueryTimeoutError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockCapabilities } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})

interface Behaviour {
  /** How long each statement that is not of the transaction itself takes. */
  takes?: number
  /** Rejects with this after `takes` instead of answering. */
  fails?: unknown
  /** Answers when it is done whatever the signal says. */
  deaf?: boolean
  over?: Partial<DriverCapabilities>
  stream?: Driver["stream"]
  connection?: "single"
}

const BOUNDARY = /^(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET )/
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function setup(behaviour: Behaviour = {}, defaults?: { timeoutMs: number }) {
  const sent: string[] = []
  const options: (DriverCallOptions | undefined)[] = []
  const work = async (sql: string, call: DriverCallOptions | undefined): Promise<void> => {
    sent.push(sql)
    options.push(call)
    if (BOUNDARY.test(sql) || !behaviour.takes) return
    const task = wait(behaviour.takes).then(() => {
      if (behaviour.fails !== undefined) throw behaviour.fails
    })
    await (behaviour.deaf ? task : withSignal(call?.signal, task))
  }
  const driver: Driver = {
    connection: behaviour.connection ?? "single",
    capabilities: mockCapabilities("pg", {
      stream: behaviour.stream ? "interleaved" : false,
      ...behaviour.over,
    }),
    async query(sql, _params, call) {
      await work(sql, call)
      return sql.includes("pg_try_advisory") ? [{ locked: true }] : [{ id: 1 }]
    },
    async execute(sql, _params, call) {
      await work(sql, call)
      return { affected: 0 }
    },
    ...(behaviour.stream ? { stream: behaviour.stream } : {}),
  }
  const db = sumak({
    dialect: pgDialect(),
    driver,
    schema,
    ...(defaults ? { defaults } : {}),
  })
  return { db, driver, sent, options, users: db.selectFrom("users").select("id") }
}

/** What `run` settled with, and when. */
function watch(run: Promise<unknown>) {
  const start = performance.now()
  const state: { error?: unknown; value?: unknown; after?: number } = {}
  run.then(
    (value) => Object.assign(state, { value, after: performance.now() - start }),
    (error: unknown) => Object.assign(state, { error, after: performance.now() - start }),
  )
  return state
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("a statement's time limit", () => {
  it("rejects with QueryTimeoutError when the time is up", async () => {
    const { users, options } = setup({ takes: 1000 })
    const call = watch(users.many({ timeoutMs: 200, label: "users.read" }))
    await vi.advanceTimersByTimeAsync(199)
    expect(call.after).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(call.after).toBe(200)
    expect(call.error).toBeInstanceOf(QueryTimeoutError)
    expect(call.error).toMatchObject({
      code: "SUMAK_RUN_TIMEOUT",
      message: 'statement timed out after 200 ms (label "users.read")',
      timeoutMs: 200,
      scope: "statement",
      label: "users.read",
    })
    expect((call.error as Error).cause).toBeUndefined()
    expect(options[0]!.signal!.aborted).toBe(true)
  })

  it("leaves the label out when there is none", async () => {
    const { users } = setup({ takes: 1000 })
    const call = watch(users.many({ timeoutMs: 200 }))
    await vi.advanceTimersByTimeAsync(200)
    expect((call.error as Error).message).toBe("statement timed out after 200 ms")
    expect(call.error).not.toHaveProperty("label")
  })

  it("leaves no timer behind", async () => {
    const { users } = setup({ takes: 50 })
    const call = watch(users.many({ timeoutMs: 200 }))
    await vi.advanceTimersByTimeAsync(50)
    expect(call.value).toEqual([{ id: 1 }])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("is the caller's signal when that fires first", async () => {
    const { users } = setup({ takes: 1000 })
    const controller = new AbortController()
    const call = watch(users.many({ timeoutMs: 200, signal: controller.signal }))
    await vi.advanceTimersByTimeAsync(100)
    controller.abort("gone")
    await vi.advanceTimersByTimeAsync(0)
    expect(call.after).toBe(100)
    expect(call.error).toBeInstanceOf(AbortError)
    expect((call.error as Error).cause).toBe("gone")
  })

  it("covers the wait for a single connection", async () => {
    const { db, users, sent } = setup()
    const open = watch(db.transaction(() => wait(500)))
    const call = watch(users.many({ timeoutMs: 200 }))
    await vi.advanceTimersByTimeAsync(200)
    expect(call.error).toBeInstanceOf(QueryTimeoutError)
    await vi.advanceTimersByTimeAsync(300)
    expect(open).not.toHaveProperty("error")
    expect(sent).toEqual(["BEGIN", "COMMIT"])
  })

  it.each([
    [{ timeoutMs: 100 }, undefined, 100],
    [{ timeoutMs: 100 }, 300, 300],
    [{ timeoutMs: 300 }, 100, 100],
  ])("defaults %o and its own %s give %i ms", async (defaults, own, expected) => {
    const { users } = setup({ takes: 1000 }, defaults)
    const call = watch(users.many(own === undefined ? {} : { timeoutMs: own }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(call.after).toBe(expected)
    expect(call.error).toMatchObject({ timeoutMs: expected })
  })

  it("0 takes the default away", async () => {
    const { users, options } = setup({ takes: 1000 }, { timeoutMs: 100 })
    const call = watch(users.many({ timeoutMs: 0 }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(call.value).toEqual([{ id: 1 }])
    expect(options[0]?.signal).toBeUndefined()
  })
})

describe("the database gives up", () => {
  const cancelled = () =>
    Object.assign(new Error("canceling statement due to user request"), { code: "57014" })

  it("past the deadline it is the time limit, with the database's error as cause", async () => {
    const fails = cancelled()
    const { users } = setup({ takes: 300, fails, deaf: true })
    const call = watch(users.many({ timeoutMs: 200 }))
    await vi.advanceTimersByTimeAsync(300)
    expect(call.error).toBeInstanceOf(QueryTimeoutError)
    expect((call.error as Error).cause).toBe(fails)
  })

  it("also when the timer has not run yet", async () => {
    const fails = cancelled()
    const { users } = setup({ takes: 100, fails, deaf: true })
    const call = watch(users.many({ timeoutMs: 200 }))
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 200)
    await vi.advanceTimersByTimeAsync(100)
    expect(call.error).toBeInstanceOf(QueryTimeoutError)
    expect((call.error as Error).cause).toBe(fails)
  })

  it("before the deadline it is a DbError", async () => {
    const { users } = setup({ takes: 100, fails: cancelled(), deaf: true })
    const call = watch(users.many({ timeoutMs: 200 }))
    await vi.advanceTimersByTimeAsync(100)
    expect(call.error).toBeInstanceOf(DbError)
    expect(call.error).toMatchObject({ kind: "cancelled", code: "SUMAK_DB_CANCELLED" })
  })
})

describe("a transaction's time limit", () => {
  const limited = "SET LOCAL statement_timeout = 200"

  it("covers the callback, and rolls back", async () => {
    const { db, sent } = setup()
    const call = watch(db.transaction(() => wait(1000), { timeoutMs: 200, label: "job" }))
    await vi.advanceTimersByTimeAsync(200)
    expect(call.after).toBe(200)
    expect(call.error).toBeInstanceOf(QueryTimeoutError)
    expect(call.error).toMatchObject({
      message: 'transaction timed out after 200 ms (label "job")',
      scope: "transaction",
    })
    expect(sent).toEqual(["BEGIN", limited, "ROLLBACK"])
  })

  it("covers a statement in flight", async () => {
    const { db, sent } = setup({ takes: 1000 })
    const call = watch(
      db.transaction((trx) => trx.selectFrom("users").select("id").many(), { timeoutMs: 200 }),
    )
    await vi.advanceTimersByTimeAsync(200)
    expect(call.error).toMatchObject({ message: "transaction timed out after 200 ms" })
    expect(sent).toEqual(["BEGIN", limited, 'SELECT "id" FROM "users"', "ROLLBACK"])
  })

  it("covers the wait for the connection, and then sends nothing", async () => {
    const { db, sent } = setup()
    watch(db.transaction(() => wait(500)))
    const second = watch(db.transaction(async () => {}, { timeoutMs: 200 }))
    await vi.advanceTimersByTimeAsync(200)
    expect(second.error).toMatchObject({ scope: "transaction" })
    await vi.advanceTimersByTimeAsync(300)
    expect(sent).toEqual(["BEGIN", "COMMIT"])
  })

  it.each(["none", "local"] as const)(
    "past it before COMMIT rolls back, with cancel: %j",
    async (cancel) => {
      const { db, sent } = setup({ over: { cancel } })
      const call = watch(
        db.transaction(
          async () => {
            vi.spyOn(performance, "now").mockReturnValue(performance.now() + 200)
          },
          { timeoutMs: 200 },
        ),
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(call.error).toMatchObject({ message: "transaction timed out after 200 ms" })
      expect(sent).toEqual(["BEGIN", limited, "ROLLBACK"])
    },
  )

  it("commits in time and leaves no timer behind", async () => {
    const { db, sent } = setup({ takes: 50 })
    const call = watch(
      db.transaction((trx) => trx.selectFrom("users").select("id").many(), { timeoutMs: 200 }),
    )
    await vi.advanceTimersByTimeAsync(50)
    expect(call.value).toEqual([{ id: 1 }])
    expect(sent.at(-1)).toBe("COMMIT")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not come from defaults, which limit the statements inside", async () => {
    const { db, sent } = setup({}, { timeoutMs: 100 })
    const call = watch(db.transaction(() => wait(1000)))
    await vi.advanceTimersByTimeAsync(1000)
    expect(call).not.toHaveProperty("error")
    expect(sent).toEqual(["BEGIN", "COMMIT"])

    const slow = setup({ takes: 1000 }, { timeoutMs: 100 })
    const inner = watch(slow.db.transaction((trx) => trx.selectFrom("users").select("id").many()))
    await vi.advanceTimersByTimeAsync(100)
    expect(inner.error).toMatchObject({ scope: "statement", timeoutMs: 100 })
    expect(slow.sent.at(-1)).toBe("ROLLBACK")
  })
})

describe("a stream's time limit", () => {
  const rows = (gaps: number[]): Driver["stream"] =>
    async function* (_sql, _params, options) {
      for (const [index, gap] of gaps.entries()) {
        await withSignal(options?.signal, wait(gap))
        yield { id: index }
      }
    }

  it("bounds each wait for a row, not the loop around it", async () => {
    const { users } = setup({ stream: rows([80, 80, 80]) })
    const read = async () => {
      const ids: number[] = []
      for await (const row of users.stream({ timeoutMs: 100 })) {
        ids.push(row.id)
        await wait(500)
      }
      return ids
    }
    const call = watch(read())
    await vi.advanceTimersByTimeAsync(5000)
    expect(call.value).toEqual([0, 1, 2])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("rejects the read that waits longer", async () => {
    const { users } = setup({ stream: rows([80, 200]) })
    const seen: number[] = []
    const read = async () => {
      for await (const row of users.stream({ timeoutMs: 100 })) seen.push(row.id)
    }
    const call = watch(read())
    await vi.advanceTimersByTimeAsync(180)
    expect(seen).toEqual([0])
    expect(call.error).toMatchObject({ message: "statement timed out after 100 ms" })
    await vi.advanceTimersByTimeAsync(1000)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("defaults.timeoutMs", () => {
  it.each([-1, 1.5, 2147483648, "5"])("refuses %j", (timeoutMs) => {
    const make = () => setup({}, { timeoutMs: timeoutMs as number })
    expect(make).toThrow(InvalidConfigError)
    expect(make).toThrow("defaults.timeoutMs must be an integer from 0 to 2147483647")
  })

  it("is refused with a driver that cannot stop waiting", () => {
    const make = () => setup({ over: { cancel: "none" } }, { timeoutMs: 100 })
    expect(make).toThrow(UnsupportedDriverFeatureError)
    expect(make).toThrow("statement timeouts are not supported by this driver")
    expect(() => setup({ over: { cancel: "none" } }, { timeoutMs: 0 })).not.toThrow()
  })

  it.each([
    {},
    { ddlLockTimeoutMs: 5000 },
    { transaction: false, ddlLockTimeoutMs: 5000, searchPath: "app" },
  ])("does not limit a migration with %o, nor its lock", async (migration) => {
    const { db, sent, options } = setup({ takes: 1000 }, { timeoutMs: 100 })
    const call = watch(applyMigration(db, {}, schema, migration))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(call).not.toHaveProperty("error")
    expect(sent.some((sql) => sql.startsWith("CREATE TABLE"))).toBe(true)
    expect(options.filter((o) => o?.signal !== undefined)).toEqual([])
  })
})
