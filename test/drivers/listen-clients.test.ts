import { describe, expect, it } from "vitest"

import type { Driver } from "../../src/driver/types.ts"
import type { BunSqlClient } from "../../src/drivers/bun-sql.ts"
import { bunSqlDriver } from "../../src/drivers/bun-sql.ts"
import type { PostgresJsClient } from "../../src/drivers/postgres-js.ts"
import { postgresJsDriver } from "../../src/drivers/postgres-js.ts"
import { usersDb } from "../driver/recording-driver.ts"
import { rejection } from "../helpers/errors.ts"

/** The `listen()` of a client that keeps one connection for all channels and opens it again. */
function client() {
  const log: string[] = []
  let handlers: { message: (p: string) => void; again?: () => void; lost?: (e: Error) => void }
  return {
    log,
    async listen(
      channel: string,
      message: (payload: string) => void,
      again?: () => void,
      lost?: (error: Error) => void,
    ) {
      log.push(`listen ${channel}`)
      handlers = { message, ...(again ? { again } : {}), ...(lost ? { lost } : {}) }
      again?.()
      return { unlisten: async () => void log.push("unlisten") }
    },
    message: (payload: string) => handlers.message(payload),
    again: () => handlers.again!(),
    lost: (error: Error) => handlers.lost!(error),
  }
}

const unused = () => {
  throw new Error("not used")
}
const postgresJs = (listen?: PostgresJsClient["listen"]): Driver =>
  postgresJsDriver({
    unsafe: unused,
    typed: unused,
    reserve: unused,
    end: async () => {},
    ...(listen ? { listen } : {}),
  } satisfies PostgresJsClient)
const bunSql = (listen?: BunSqlClient["listen"], adapter = "postgres"): Driver =>
  bunSqlDriver({
    options: { adapter },
    unsafe: unused,
    reserve: unused,
    close: async () => {},
    ...(listen ? { listen } : {}),
  } satisfies BunSqlClient)

const listenOn = (driver: Driver) => usersDb("pg", driver).listen("Orders")
type Listener = Awaited<ReturnType<typeof listenOn>>

const next = async (listener: Listener): Promise<string | undefined> => {
  for await (const { payload } of listener) return payload
  return undefined
}

describe.each([
  ["postgresJsDriver", postgresJs, "CONNECTION_CLOSED"],
  ["bunSqlDriver", bunSql, "ERR_POSTGRES_CONNECTION_CLOSED"],
] as const)("%s", (_, make, code) => {
  it("hands the channel to the client, which quotes it, and gives the messages on", async () => {
    const mock = client()
    const listener = await listenOn(make(mock.listen))
    mock.message("1")
    expect(await next(listener)).toBe("1")
    expect(mock.log).toEqual(["listen Orders", "unlisten"])
  })

  it("a client that listens again has lost messages, so the listener ends", async () => {
    const mock = client()
    const listener = await listenOn(make(mock.listen))
    mock.again()
    expect(await rejection(next(listener))).toMatchObject({ kind: "connection", nativeCode: code })
    expect(mock.log).toEqual(["listen Orders", "unlisten"])
  })

  it("declares listen only where the client has it", async () => {
    expect(make(client().listen).capabilities.listen).toBe(true)
    expect(make().capabilities).not.toHaveProperty("listen")
    expect(make()).not.toHaveProperty("listen")
  })
})

describe("one client only", () => {
  it("postgres.js says why the connection was lost", async () => {
    const mock = client()
    const listener = await listenOn(postgresJs(mock.listen))
    const cause = Object.assign(new Error("terminating connection"), { code: "57P01" })
    mock.lost(cause)
    expect(await rejection(next(listener))).toMatchObject({
      kind: "connection",
      nativeCode: "57P01",
      cause,
    })
  })

  it("Bun.SQL has LISTEN for PostgreSQL only", () => {
    expect(bunSql(client().listen, "mysql").capabilities).not.toHaveProperty("listen")
  })
})
