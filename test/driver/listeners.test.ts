import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MockInstance } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { LogEvent, LogOption } from "../../src/driver/log.ts"
import type { OnQueryErrorHandler, OnQueryListener, QueryEvent } from "../../src/driver/types.ts"
import { combineListeners } from "../../src/otel.ts"
import { debugLogger } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SumakConfig } from "../../src/sumak.ts"
import { recordingDriver, tick } from "./recording-driver.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})

type Options = Partial<Omit<SumakConfig<typeof schema, "pg">, "dialect" | "schema">>

const make = (options: Options) =>
  sumak({ dialect: pgDialect(), schema, driver: recordingDriver("single"), ...options })
type Db = ReturnType<typeof make>

const read = (db: Db) =>
  db
    .selectFrom("users")
    .select("id")
    .where(({ users }) => users.id.eq(1))
    .many()

const boom = new Error("listener boom")
const throwing: OnQueryListener = () => {
  throw boom
}

let error: MockInstance<typeof console.error>
let info: MockInstance<typeof console.log>
beforeEach(() => {
  error = vi.spyOn(console, "error").mockImplementation(() => {})
  info = vi.spyOn(console, "log").mockImplementation(() => {})
})
afterEach(() => {
  error.mockRestore()
  info.mockRestore()
})

describe("a listener that throws", () => {
  it("does not break the query, and reaches the console once", async () => {
    const db = make({ onQuery: throwing })
    await expect(read(db)).resolves.toEqual([])
    await read(db)
    expect(error.mock.calls).toEqual([["sumak onQuery listener threw", boom]])
  })

  it("once for the root: use(), withSchema() and transactions share the memory", async () => {
    const db = make({ onQuery: throwing })
    await read(db)
    await read(db.use({ name: "other" }) as Db)
    await read(db.withSchema("app") as Db)
    await db.transaction((trx) => trx.selectFrom("users").select("id").many())
    expect(error).toHaveBeenCalledTimes(1)
    await read(make({ onQuery: throwing }))
    expect(error).toHaveBeenCalledTimes(2)
  })

  it("once per listener, and the others still run", async () => {
    const seen: string[] = []
    const plugin = (listener: OnQueryListener): SumakPlugin => ({
      name: "observer",
      setup: (api) => api.addOnQuery(listener),
    })
    const db = make({
      onQuery: throwing,
      plugins: [
        plugin(() => {
          throw new Error("second")
        }),
        plugin((e) => seen.push(e.phase)),
      ],
    })
    await read(db)
    expect(seen).toEqual(["start", "end"])
    expect(error.mock.calls.map((c) => (c[1] as Error).message)).toEqual([
      "listener boom",
      "second",
    ])
  })

  it("a rejected promise is reported the same way", async () => {
    const db = make({
      onQuery: async () => {
        throw boom
      },
    })
    await expect(read(db)).resolves.toEqual([])
    await tick()
    expect(error.mock.calls).toEqual([["sumak onQuery listener threw", boom]])
  })

  it("the error of a combined listener is reported too", async () => {
    await read(make({ onQuery: combineListeners(throwing, () => {}) }))
    expect(error.mock.calls).toEqual([["sumak onQuery listener threw", boom]])
  })
})

describe("onQueryError", () => {
  it("receives the error and the event every time, and the console stays silent", async () => {
    const calls: [unknown, string | undefined][] = []
    const onQueryError: OnQueryErrorHandler = (cause, event) => calls.push([cause, event?.phase])
    const db = make({ onQuery: throwing, onQueryError })
    await read(db)
    await read(db)
    expect(calls).toEqual([
      [boom, "start"],
      [boom, "end"],
      [boom, "start"],
      [boom, "end"],
    ])
    expect(error).not.toHaveBeenCalled()
  })

  it("receives rejections", async () => {
    const onQueryError = vi.fn()
    await read(
      make({ onQuery: (async () => Promise.reject(boom)) as OnQueryListener, onQueryError }),
    )
    await tick()
    expect(onQueryError).toHaveBeenCalledTimes(2)
    expect(onQueryError.mock.calls[0]![0]).toBe(boom)
  })

  it("reaches the console once when it throws or rejects itself", async () => {
    const own = new Error("handler boom")
    for (const onQueryError of [
      () => {
        throw own
      },
      async () => {
        throw own
      },
    ] as OnQueryErrorHandler[]) {
      error.mockClear()
      await expect(read(make({ onQuery: throwing, onQueryError }))).resolves.toEqual([])
      await tick()
      expect(error.mock.calls).toEqual([["sumak onQueryError threw", own]])
    }
  })

  it("receives what a debugLogger sink and filter throw, without an event when compiling", async () => {
    for (const option of ["sink", "filter"] as const) {
      const calls: [unknown, string | undefined][] = []
      const db = make({
        plugins: [debugLogger({ [option]: throwing })],
        onQueryError: (cause, event) => calls.push([cause, event?.phase]),
      })
      await expect(read(db)).resolves.toEqual([])
      expect(calls).toEqual([
        [boom, undefined],
        [boom, "start"],
        [boom, "end"],
      ])
    }
  })

  it("a debugLogger sink reaches the console once, over compile and run", async () => {
    await read(make({ plugins: [debugLogger({ sink: throwing as never })] }))
    expect(error.mock.calls).toEqual([["sumak onQuery listener threw", boom]])
  })

  it("receives the rejection of an async sink", async () => {
    const onQueryError = vi.fn()
    await read(make({ plugins: [debugLogger({ sink: () => Promise.reject(boom) })], onQueryError }))
    await tick()
    expect(onQueryError).toHaveBeenCalledTimes(3)
  })
})

describe("log", () => {
  const failing = () => recordingDriver("single", (sql) => sql.startsWith("DELETE"))
  const remove = (db: Db) =>
    db
      .deleteFrom("users")
      .where(({ users }) => users.name.eq("ada"))
      .exec()

  it("true prints one line per end and error, without values", async () => {
    const db = make({ log: true, driver: failing() })
    await read(db)
    await expect(remove(db)).rejects.toThrow()
    const lines = info.mock.calls.map((c) => c.join(" ").replace(/\d+\.\d\dms/, "1.42ms"))
    expect(lines).toEqual([
      'SELECT "id" FROM "users" WHERE ("id" = $1) -- $1=<number> (1.42ms)',
      'DELETE FROM "users" WHERE ("name" = $1) -- $1=<string> (1.42ms) error=SUMAK_DB_UNKNOWN: database error',
    ])
    expect(error).not.toHaveBeenCalled()
  })

  it('"errors" prints error events only, with console.error', async () => {
    const db = make({ log: "errors", driver: failing() })
    await read(db)
    await expect(remove(db)).rejects.toThrow()
    expect(info).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0]![0]).toMatch(/^DELETE .* error=SUMAK_DB_UNKNOWN: database error$/)
  })

  it("a function gets every event, with printed parameters and a safe error", async () => {
    const events: LogEvent[] = []
    const db = make({ log: (event) => events.push(event), driver: failing() })
    await expect(remove(db)).rejects.toThrow()
    expect(events.map((e) => [e.phase, e.params, e.operation, e.table])).toEqual([
      ["start", ["<string>"], "DELETE", "users"],
      ["error", ["<string>"], "DELETE", "users"],
    ])
    expect(events[1]).toMatchObject({
      error: { name: "DbError", code: "SUMAK_DB_UNKNOWN", message: "database error" },
    })
    expect(JSON.stringify(events)).not.toContain("ada")
  })

  it("runs after onQuery and the plugins, and its errors are reported", async () => {
    const order: string[] = []
    const onQueryError = vi.fn()
    const db = make({
      onQuery: (e: QueryEvent) => order.push(`onQuery ${e.phase}`),
      plugins: [debugLogger({ sink: (e) => order.push(`plugin ${e.phase}`) })],
      log: (e) => {
        order.push(`log ${e.phase}`)
        throw boom
      },
      onQueryError,
    })
    await read(db)
    expect(order).toEqual([
      "plugin compile",
      "onQuery start",
      "plugin exec-start",
      "log start",
      "onQuery end",
      "plugin exec-end",
      "log end",
    ])
    expect(onQueryError).toHaveBeenCalledTimes(2)
  })

  it("false and no option print nothing", async () => {
    await read(make({ log: false }))
    await read(make({}))
    expect(info).not.toHaveBeenCalled()
  })

  it("refuses other values, and so do onQueryError and sqlComments", () => {
    expect(() => make({ log: "all" as LogOption })).toThrow('log must be true, false, "errors"')
    expect(() => make({ log: null as never })).toThrow("log must be")
    expect(() => make({ onQueryError: true as never })).toThrow("onQueryError must be a function")
    expect(() => make({ sqlComments: "yes" as never })).toThrow("sqlComments must be")
  })
})
