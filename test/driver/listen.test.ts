import { describe, expect, it } from "vitest"

import type { ChannelListener } from "../../src/driver/listen.ts"
import type { Driver, DriverCapabilities, DriverListenOptions } from "../../src/driver/types.ts"
import { AbortError } from "../../src/driver/types.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import type { PgClient } from "../../src/drivers/pg.ts"
import {
  ConnectionClosedError,
  DbError,
  IdentifierTooLongError,
  InvalidArgumentError,
  UnsupportedDialectFeatureError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { mockDriver } from "../helpers/driver.ts"
import { rejection } from "../helpers/errors.ts"
import { recordingDriver, tick, usersDb } from "./recording-driver.ts"

/** A driver whose messages and losses the test makes. */
function setup(
  over: {
    opened?: Promise<void>
    stop?: () => Promise<void>
    can?: Partial<DriverCapabilities>
  } = {},
) {
  const log: string[] = []
  let given: DriverListenOptions | undefined
  const driver: Driver = mockDriver(
    "pg",
    {
      name: "mock",
      query: async () => [],
      execute: async () => ({ affected: 0 }),
      async listen(channel, options) {
        log.push(`listen ${channel}`)
        given = options
        await over.opened
        return async () => {
          log.push("stop")
          await over.stop?.()
        }
      },
      async transaction(fn) {
        return fn(recordingDriver("single"))
      },
      async pin(fn) {
        return fn(recordingDriver("single"))
      },
      async close() {
        log.push("close")
      },
    },
    { listen: true, ...over.can },
  )
  return {
    db: usersDb("pg", driver),
    log,
    send: (...payloads: string[]) => payloads.forEach((payload) => given!.onMessage(payload)),
    lose: (error: unknown) => given!.onLost(error),
  }
}
type PgDb = ReturnType<typeof usersDb>

async function read(listener: ChannelListener, count = Infinity): Promise<string[]> {
  const payloads: string[] = []
  for await (const { payload } of listener) if (payloads.push(payload) === count) break
  return payloads
}

const LOST = Object.assign(new Error("terminating connection"), { code: "57P01" })

describe("db.listen()", () => {
  it("reads the messages in order, those that arrived before the loop and those after", async () => {
    const { db, log, send } = setup()
    const listener = await db.listen("orders")
    expect(listener.channel).toBe("orders")
    send("1", "2")
    const seen: unknown[] = []
    const reading = (async () => {
      for await (const message of listener) if (seen.push(message) === 4) break
    })()
    await tick()
    expect(seen).toEqual([
      { channel: "orders", payload: "1" },
      { channel: "orders", payload: "2" },
    ])
    expect(log).toEqual(["listen orders"])
    send("3", "4", "5")
    await reading
    expect(seen).toHaveLength(4)
    expect(log).toEqual(["listen orders", "stop"])
    send("6")
    expect(await read(listener)).toEqual([])
  })

  it("resolves only once the server listens", async () => {
    let listening = (): void => {}
    const opened = new Promise<void>((resolve) => {
      listening = resolve
    })
    const { db } = setup({ opened })
    let resolved = false
    const opening = db.listen("orders").then(() => {
      resolved = true
    })
    await tick()
    expect(resolved).toBe(false)
    listening()
    await opening
  })

  it("close() ends a loop that waits, drops what was not read and stops once", async () => {
    const { db, log, send } = setup()
    const listener = await db.listen("orders")
    const reading = read(listener)
    await tick()
    send("1")
    await tick()
    await listener.close()
    await listener.close()
    expect(await reading).toEqual(["1"])
    expect(log).toEqual(["listen orders", "stop"])

    const unread = await db.listen("orders")
    send("1")
    await unread.close()
    expect(await read(unread)).toEqual([])
  })

  it("await using closes it, also when the client cannot stop", async () => {
    const { db, log } = setup({ stop: () => Promise.reject(new Error("gone")) })
    {
      await using listener = await db.listen("orders")
      expect(listener.channel).toBe("orders")
    }
    expect(log).toEqual(["listen orders", "stop"])
  })
})

describe("the iterator of a listener", () => {
  it("return() stops listening before the first next()", async () => {
    const { db, log, send } = setup()
    const messages = (await db.listen("orders"))[Symbol.asyncIterator]()
    send("1")
    expect(await messages.return()).toEqual({ done: true, value: undefined })
    expect(log).toEqual(["listen orders", "stop"])
    expect(await messages.next()).toEqual({ done: true, value: undefined })
  })

  it("return() ends a next() that waits", async () => {
    const { db, log } = setup()
    const messages = (await db.listen("orders"))[Symbol.asyncIterator]()
    const waiting = messages.next()
    await tick()
    expect(await messages.return()).toEqual({ done: true, value: undefined })
    expect(await waiting).toEqual({ done: true, value: undefined })
    expect(log).toEqual(["listen orders", "stop"])
  })
})

describe("a reader that is too slow", () => {
  it("reads what waited, then learns that the listener was closed", async () => {
    const { db, log, send } = setup()
    const listener = await db.listen("orders", { maxWaiting: 2 })
    send("1", "2", "secret", "4")
    await tick()
    expect(log).toEqual(["listen orders", "stop"])
    const messages = listener[Symbol.asyncIterator]()
    expect(await messages.next()).toMatchObject({ value: { payload: "1" } })
    expect(await messages.next()).toMatchObject({ value: { payload: "2" } })
    const error = await rejection(messages.next())
    expect(error).toBeInstanceOf(ConnectionClosedError)
    expect(error).toMatchObject({
      message: "the listener was closed: 2 messages were waiting to be read and more came",
    })
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain("secret")
  })

  it("has room for 10,000 messages, and for new ones once some are read", async () => {
    const { db, log, send } = setup()
    const listener = await db.listen("orders")
    const messages = listener[Symbol.asyncIterator]()
    send(...Array.from({ length: 10_000 }, (_, i) => String(i)))
    await messages.next()
    send("last")
    expect(log).toEqual(["listen orders"])
    send("too many")
    await tick()
    expect(log).toEqual(["listen orders", "stop"])
  })
})

describe("a signal", () => {
  it("that fires at any moment around the server's answer ends the listener", async () => {
    for (let turns = 0; turns < 12; turns++) {
      const { db, log } = setup()
      const controller = new AbortController()
      const failed = rejection(
        db.listen("orders", { signal: controller.signal }).then((listener) => read(listener)),
      )
      for (let i = 0; i < turns; i++) await Promise.resolve()
      controller.abort()
      expect(await failed).toBeInstanceOf(AbortError)
      await tick()
      expect(log).toEqual(["listen orders", "stop"])
    }
  })

  it("that has fired sends nothing", async () => {
    const { db, log } = setup()
    const error = await rejection(db.listen("orders", { signal: AbortSignal.abort("why") }))
    expect(error).toBeInstanceOf(AbortError)
    expect(error).toMatchObject({ cause: "why" })
    expect(log).toEqual([])
  })

  it("rejects while the connection is opened, and the subscription is ended once it is there", async () => {
    let listening = (): void => {}
    const opened = new Promise<void>((resolve) => {
      listening = resolve
    })
    const { db, log } = setup({ opened })
    const controller = new AbortController()
    const opening = rejection(db.listen("orders", { signal: controller.signal }))
    await tick()
    controller.abort()
    expect(await opening).toBeInstanceOf(AbortError)
    listening()
    await tick()
    expect(log).toEqual(["listen orders", "stop"])
  })

  it("ends the loop with AbortError, at once and without what was not read", async () => {
    const { db, log, send } = setup({ stop: () => new Promise(() => {}) })
    const controller = new AbortController()
    const listener = await db.listen("orders", { signal: controller.signal })
    send("1")
    controller.abort("why")
    const error = await rejection(read(listener))
    expect(error).toBeInstanceOf(AbortError)
    expect(error).toMatchObject({ cause: "why" })
    expect(log).toEqual(["listen orders", "stop"])
  })
})

describe("a lost connection", () => {
  it("throws after the messages that had arrived, as a DbError of kind connection", async () => {
    const { db, log, send, lose } = setup({ stop: () => new Promise(() => {}) })
    const listener = await db.listen("orders")
    send("1", "2")
    lose(LOST)
    send("late")
    lose(new Error("again"))
    const seen: string[] = []
    const error = await rejection(
      (async () => {
        for await (const { payload } of listener) seen.push(payload)
      })(),
    )
    expect(seen).toEqual(["1", "2"])
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({
      kind: "connection",
      nativeCode: "57P01",
      sql: 'LISTEN "orders"',
      cause: LOST,
    })
    expect(log).toEqual(["listen orders", "stop"])
    expect(await rejection(read(listener))).toBe(error)
    await listener.close()
    expect(await rejection(read(listener))).toBe(error)
  })

  it("is one too when the server ended an idle session", async () => {
    const { db, lose } = setup()
    const listener = await db.listen("orders")
    lose(Object.assign(new Error("terminating connection"), { code: "57P05" }))
    expect(await rejection(read(listener))).toMatchObject({ kind: "connection" })
  })

  it("wakes a loop that waits", async () => {
    const { db, lose } = setup()
    const listener = await db.listen("orders")
    const reading = rejection(read(listener))
    await tick()
    lose(LOST)
    expect(await reading).toMatchObject({ kind: "connection" })
  })

  it("while LISTEN is sent is told by the first read", async () => {
    let stops = 0
    const driver = mockDriver(
      "pg",
      {
        name: "mock",
        query: async () => [],
        execute: async () => ({ affected: 0 }),
        async listen(_channel, { onLost }) {
          onLost(LOST)
          return async () => void stops++
        },
      },
      { listen: true },
    )
    const listener = await usersDb("pg", driver).listen("orders")
    expect(await rejection(read(listener))).toMatchObject({ kind: "connection" })
    expect(stops).toBe(1)
  })
})

describe("db.close()", () => {
  it("ends the listeners, then closes the driver", async () => {
    const { db, log } = setup()
    const [first, second] = [await db.listen("a"), await db.listen("b")]
    const reading = rejection(read(first))
    await second.close()
    await db.close()
    expect(log).toEqual(["listen a", "listen b", "stop", "stop", "close"])
    expect(await reading).toBeInstanceOf(ConnectionClosedError)
    expect(await rejection(db.listen("a"))).toBeInstanceOf(ConnectionClosedError)
  })

  it("refuses a listener that was being opened, and ends it", async () => {
    let listening = (): void => {}
    const opened = new Promise<void>((resolve) => {
      listening = resolve
    })
    const { db, log } = setup({ opened })
    const opening = rejection(db.listen("a"))
    await tick()
    await db.close()
    listening()
    expect(await opening).toBeInstanceOf(ConnectionClosedError)
    await tick()
    expect(log).toEqual(["listen a", "close", "stop"])
  })
})

describe("what db.listen() refuses", () => {
  it("a channel that is no name PostgreSQL keeps", async () => {
    const { db, log } = setup()
    for (const channel of ["", undefined as unknown as string]) {
      expect(await rejection(db.listen(channel))).toBeInstanceOf(InvalidArgumentError)
    }
    expect(await rejection(db.listen("é".repeat(32)))).toBeInstanceOf(IdentifierTooLongError)
    expect(log).toEqual([])
  })

  it("a maxWaiting that is no positive integer", async () => {
    const { db, log } = setup()
    for (const maxWaiting of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(await rejection(db.listen("orders", { maxWaiting }))).toBeInstanceOf(
        InvalidArgumentError,
      )
    }
    expect(log).toEqual([])
  })

  it("another database", async () => {
    for (const dialect of ["mysql", "sqlite", "mssql"] as const) {
      const db = usersDb(dialect, recordingDriver("single", undefined, dialect))
      expect(await rejection(db.listen("orders"))).toBeInstanceOf(UnsupportedDialectFeatureError)
    }
  })

  it("a driver that cannot", async () => {
    const { db, log } = setup({ can: { listen: false } })
    const error = await rejection(db.listen("orders"))
    expect(error).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(error).toMatchObject({
      feature: "listen",
      driver: "mock",
      message: "listen() is not supported by mock",
    })
    expect(log).toEqual([])
  })

  it("the instance of a transaction or of db.connection()", async () => {
    const { db, log } = setup()
    const refused = async (on: PgDb): Promise<void> => {
      expect(await rejection(on.listen("orders"))).toMatchObject({
        name: "InvalidArgumentError",
        message:
          "listen() needs a connection of its own; call it on the instance sumak() returned.",
      })
    }
    await db.transaction(refused)
    await db.connection(refused)
    expect(log).toEqual([])
  })
})

describe("pgDriver listens on a client of its pool", () => {
  type Handler = (value: unknown) => void

  function pool(failOn?: RegExp) {
    const sql: string[] = []
    const released: unknown[] = []
    const handlers: Record<string, Handler[]> = {}
    const query = async (text: unknown) => {
      sql.push(String(text))
      if (failOn?.test(String(text))) throw new Error("refused")
      return { rows: [], rowCount: 0 }
    }
    const client: PgClient = {
      query,
      release: (error) => void released.push(error),
      on: (event, listener) => (handlers[event] ??= []).push(listener),
    }
    let ended = 0
    return {
      sql,
      released,
      emit: (event: string, value?: unknown) => handlers[event]?.forEach((handle) => handle(value)),
      query,
      connect: async () => client,
      end: async () => void ended++,
      ended: () => ended,
    }
  }
  const open = (client: Parameters<typeof pgDriver>[0]) => usersDb("pg", pgDriver(client))

  it("quotes the channel, reads its notifications only, and destroys the client", async () => {
    const mock = pool()
    const listener = await open(mock).listen('Orders "new"')
    expect(mock.sql).toEqual(['LISTEN "Orders ""new"""'])
    mock.emit("notification", { channel: "orders", payload: "other" })
    mock.emit("notification", { channel: 'Orders "new"', payload: "1" })
    mock.emit("notification", { channel: 'Orders "new"' })
    expect(await read(listener, 2)).toEqual(["1", ""])
    expect(mock.released).toEqual([true])
  })

  it("tells an error and an end of the client as a lost connection", async () => {
    for (const [event, value] of [
      ["error", LOST],
      ["end", undefined],
    ] as const) {
      const mock = pool()
      const listener = await open(mock).listen("orders")
      mock.emit(event, value)
      expect(await rejection(read(listener))).toMatchObject({ kind: "connection" })
      await tick()
      expect(mock.released).toEqual([true])
    }
  })

  it("destroys the client when LISTEN fails", async () => {
    const mock = pool(/^LISTEN/)
    expect(await rejection(open(mock).listen("orders"))).toBeInstanceOf(DbError)
    expect(mock.released).toEqual([true])
  })

  it("gives its clients back before the pool is closed, which waits for them", async () => {
    const mock = pool()
    const db = open(mock)
    await db.listen("orders")
    await db.close()
    expect([mock.released, mock.ended()]).toEqual([[true], 1])
  })

  it("a single client does not", async () => {
    const { query } = pool()
    expect(pgDriver({ query }).capabilities).not.toHaveProperty("listen")
    expect(await rejection(open({ query }).listen("orders"))).toBeInstanceOf(
      UnsupportedDriverFeatureError,
    )
  })
})
