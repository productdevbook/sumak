import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver, DriverCapabilities, ExecuteResult } from "../../src/driver/types.ts"
import { withSignal } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { InvalidParameterError, UnsupportedDriverFeatureError } from "../../src/errors.ts"
import { driverContract } from "../../src/testing.ts"
import type { DriverContractCase, DriverContractTarget } from "../../src/testing.ts"
import { mockCapabilities } from "../helpers/driver.ts"

const CASES = [
  "capabilities.consistent",
  "params.roundtrip",
  "affected.counts",
  "returning.rows",
  "insertid",
  "errors.kinds",
  "abort.before",
  "abort.during",
  "timeout.statement",
  "tx.commit",
  "tx.rollback",
  "tx.savepoint",
  "tx.options",
  "tx.settings",
  "tx.closed",
  "stream.all",
  "stream.break",
  "batch.atomic",
  "copy.atomic",
  "listen.messages",
  "release.once",
]

const sqlite: DriverCapabilities = {
  dialect: "sqlite",
  transactions: "interactive",
  savepoints: true,
  isolation: [],
  stream: "exclusive",
  cancel: "none",
  namedStatements: false,
  settings: false,
  copy: false,
}

interface Opened {
  readonly cases: readonly DriverContractCase[]
  readonly log: { made: number; disposed: number; sql: string[] }
}

/** The contract for better-sqlite3 as `change` makes it. */
function contract(
  change: (driver: Driver) => Driver = (driver) => driver,
  over: Partial<DriverCapabilities> = {},
): Opened {
  const log: Opened["log"] = { made: 0, disposed: 0, sql: [] }
  const capabilities = { ...sqlite, ...over }
  const cases = driverContract({
    dialect: sqliteDialect(),
    capabilities,
    connections: 2,
    async make() {
      log.made++
      const db = new Database(":memory:")
      const real = betterSqlite3Driver(db)
      const spied: Driver = {
        ...real,
        capabilities,
        query(sql, params, options) {
          log.sql.push(sql)
          return real.query(sql, params, options)
        },
        execute(sql, params, options) {
          log.sql.push(sql)
          return real.execute(sql, params, options)
        },
      }
      if (capabilities.stream === false) delete spied.stream
      return {
        driver: change(spied),
        async dispose() {
          log.disposed++
          db.close()
        },
      }
    },
  })
  return { cases, log }
}

/** `driver` as a pool of one connection. */
const pooled = (driver: Driver): Driver => ({
  ...driver,
  connection: "pooled",
  pin: (fn) => fn(driver),
  async transaction(fn) {
    await driver.execute("BEGIN", [])
    try {
      const value = await fn(driver)
      await driver.execute("COMMIT", [])
      return value
    } catch (error) {
      await driver.execute("ROLLBACK", [])
      throw error
    }
  },
})

/** The contract for a driver that sends the SQL of another database to better-sqlite3. */
function translated(
  dialect: DriverContractTarget["dialect"],
  capabilities: DriverCapabilities,
  change: (driver: Driver, db: Database.Database) => Partial<Driver>,
): readonly DriverContractCase[] {
  const text = (sql: string) => sql.replace(/\$\d+/g, "?").replace(" AUTO_INCREMENT", "")
  return driverContract({
    dialect,
    capabilities,
    connections: 2,
    async make() {
      const db = new Database(":memory:")
      const real = betterSqlite3Driver(db)
      const driver: Driver = {
        capabilities,
        query: (sql, params, options) => real.query(text(sql), params, options),
        execute: (sql, params, options) => real.execute(text(sql), params, options),
      }
      return {
        driver: { ...driver, ...change(driver, db) },
        async dispose() {
          db.close()
        },
      }
    },
  })
}

const run = (cases: readonly DriverContractCase[], name: string): Promise<void> => {
  const found = cases.find((c) => c.name === name)
  if (!found) throw new Error(`no case ${name} in ${cases.map((c) => c.name).join(", ")}`)
  return found.run()
}

describe("the list of cases", () => {
  const namesFor = (
    dialect: Parameters<typeof driverContract>[0]["dialect"],
    can: DriverCapabilities,
  ) =>
    driverContract({
      dialect,
      capabilities: can,
      make: () => Promise.reject(new Error("not opened")),
    }).map(({ name }) => name)

  it("is every case, in order, for a driver that can do everything", () => {
    const can = mockCapabilities("pg", {
      stream: "interleaved",
      cancel: "server",
      settings: true,
      listen: true,
    })
    expect(namesFor(pgDialect(), can)).toEqual(CASES)
  })

  it("replaces what the capabilities rule out and drops nothing", () => {
    const nothing = mockCapabilities("pg", {
      transactions: "none",
      savepoints: false,
      isolation: [],
      cancel: "none",
    })
    const names = namesFor(pgDialect(), nothing)
    expect(names.map((name) => name.replace(/\.refused$/, ""))).toEqual(CASES)
    expect(names.filter((name) => !name.endsWith(".refused"))).toEqual([
      "capabilities.consistent",
      "params.roundtrip",
      "affected.counts",
      "returning.rows",
      "insertid",
      "errors.kinds",
      "abort.before",
      "release.once",
    ])
  })

  it("asks the dialect whether an insert returns rows", () => {
    const refused = "returning.rows.refused"
    expect(namesFor(mysqlDialect(), mockCapabilities("mysql"))).toContain(refused)
    expect(namesFor(mysqlDialect({ flavor: "mariadb" }), mockCapabilities("mysql"))).not.toContain(
      refused,
    )
    expect(namesFor(mssqlDialect(), mockCapabilities("mssql"))).not.toContain(refused)
  })
})

describe("what a case does", () => {
  it("opens one driver, drops its tables and disposes of it", async () => {
    const { cases, log } = contract()
    await run(cases, "tx.commit")
    expect(log).toMatchObject({ made: 1, disposed: 1 })
    expect(log.sql.filter((sql) => sql.startsWith("CREATE TABLE"))).toHaveLength(5)
    expect(log.sql.at(-1)).toBe('DROP TABLE IF EXISTS "sumak_conf_rows"')
  })

  it("disposes of the driver when it fails", async () => {
    const { cases, log } = contract((driver) => ({
      ...driver,
      query: () => Promise.reject(new Error("no")),
    }))
    await expect(run(cases, "tx.commit")).rejects.toThrow()
    expect(log).toMatchObject({ made: 1, disposed: 1 })
  })

  it("a refused case sends nothing", async () => {
    const { cases, log } = contract(undefined, {
      transactions: "none",
      savepoints: false,
      stream: false,
    })
    const refused = cases.filter(({ name }) => name.endsWith(".refused"))
    expect(refused.length).toBeGreaterThan(8)
    for (const { run: attempt } of refused) await attempt()
    expect(log.sql).toEqual([])
  })

  it("a refused savepoint is tried inside a transaction", async () => {
    const { cases, log } = contract(undefined, { savepoints: false })
    await run(cases, "tx.savepoint.refused")
    expect(log.sql).toContain("BEGIN IMMEDIATE")
    expect(log.sql.filter((sql) => sql.startsWith("SAVEPOINT"))).toEqual([])
  })

  it("takes a driver that says it lacks an option of its database", async () => {
    const { cases } = contract((driver) => ({
      ...driver,
      execute(sql, params, options) {
        if (sql !== "BEGIN EXCLUSIVE") return driver.execute(sql, params, options)
        throw new UnsupportedDriverFeatureError({
          driver: driver.name,
          feature: "locking",
          message: "EXCLUSIVE is not supported",
        })
      },
    }))
    await run(cases, "tx.options")
  })
})

describe('a driver whose integers are "safe"', () => {
  const safe = { integers: "safe" } as const

  it("passes when it refuses a bigint past 2^53", async () => {
    const { cases } = contract(
      (driver) => ({
        ...driver,
        async execute(sql, params, options) {
          const at = params.findIndex(
            (value) => typeof value === "bigint" && !Number.isSafeInteger(Number(value)),
          )
          if (at < 0) return driver.execute(sql, params, options)
          throw new InvalidParameterError({ position: at + 1, message: "past 2^53" })
        },
      }),
      safe,
    )
    await run(cases, "params.roundtrip")
  })

  it("fails when it sends one", async () => {
    const { cases } = contract(undefined, safe)
    await expect(run(cases, "params.roundtrip")).rejects.toThrow(/a bigint past 2\^53/)
  })
})

describe("a driver that breaks the contract fails", () => {
  const broken: [string, string, (driver: Driver) => Driver, RegExp][] = [
    [
      "declares something else",
      "capabilities.consistent",
      (d) => ({ ...d, capabilities: { ...d.capabilities, namedStatements: true } }),
      /^capabilities: expected/,
    ],
    [
      "rounds a bigint",
      "params.roundtrip",
      (d) => ({ ...d, query: (sql, params) => d.query(sql, params) }),
      /./,
    ],
    [
      "drops the milliseconds of a date",
      "params.roundtrip",
      (d) => ({
        ...d,
        execute: (sql, params, options) =>
          d.execute(
            sql,
            params.map((value) =>
              typeof value === "string" ? value.replace(".123", ".000") : value,
            ),
            options,
          ),
      }),
      /^column "at": expected/,
    ],
    [
      "counts no rows",
      "affected.counts",
      (d) => ({
        ...d,
        execute: async (...args) => {
          await d.execute(...args)
          return { affected: 0 }
        },
      }),
      /^affected by the insert: expected 3, got 0$/,
    ],
    [
      "reports no insertId",
      "insertid",
      (d) => ({
        ...d,
        execute: async (...args) => ({ affected: (await d.execute(...args)).affected }),
      }),
      /^insertId: expected 1, got undefined$/,
    ],
    [
      "hides the code of an error",
      "errors.kinds",
      (d) => ({
        ...d,
        execute: (...args) => d.execute(...args).catch(() => Promise.reject(new Error("failed"))),
      }),
      /^DbError.kind: expected "unique", got "unknown"$/,
    ],
    [
      "ignores an aborted signal",
      "abort.before",
      (d) => ({ ...pooled(d), execute: (sql, params) => d.execute(sql, params) }),
      /^exec\(\): expected a rejection/,
    ],
    [
      "commits instead of rolling back",
      "tx.rollback",
      (d) => ({
        ...d,
        execute: (sql, params, options) =>
          d.execute(sql === "ROLLBACK" ? "COMMIT" : sql, params, options),
      }),
      /^rows after ROLLBACK: expected \[\], got \[1\]$/,
    ],
    [
      "drops the last row of a stream",
      "stream.all",
      (d) => ({
        ...d,
        async *stream(...args) {
          let held: Record<string, unknown> | undefined
          for await (const row of d.stream!(...args)) {
            if (held) yield held
            held = row
          }
        },
      }),
      /^rows streamed: expected 1000, got 999$/,
    ],
    [
      "ignores a signal while it streams",
      "stream.break",
      (d) => ({ ...d, stream: (sql, params) => d.stream!(sql, params) }),
      /^an aborted stream: expected a rejection/,
    ],
    [
      "counts the rows of an earlier statement for RETURNING",
      "returning.rows",
      (d) => ({
        ...d,
        execute: async (sql, params, options) => {
          const result = await d.execute(sql, params, options)
          return sql.includes("RETURNING") ? { ...result, affected: 2 } : result
        },
      }),
      /^affected by an insert that returns its row: expected 1, got 2$/,
    ],
    [
      "runs a batch without a transaction",
      "batch.atomic",
      (d) => ({
        ...d,
        async batch(statements) {
          const out = []
          for (const { sql, params, returnsRows } of statements) {
            out.push(returnsRows ? await d.query(sql, params) : await d.execute(sql, params))
          }
          return out
        },
      }),
      /^rows after a batch that failed: expected \[1,2\], got \[1,2,3\]$/,
    ],
  ]

  it.each(broken)("%s", async (_, name, change, message) => {
    await expect(run(contract(change).cases, name)).rejects.toThrow(message)
  })

  it.each([
    ["stops the statement", true],
    ["only rejects the call", false],
  ])('cancel: "server" on a driver that %s', { timeout: 15_000 }, async (_, stops) => {
    const can = mockCapabilities("pg", { transactions: "none", cancel: "server" })
    const cases = translated(pgDialect(), can, (driver, db) => ({
      query: (sql, params, options) =>
        sql.includes("pg_sleep")
          ? withSignal(options?.signal, new Promise<never>(() => {}))
          : driver.query(sql, params, options),
      execute(sql, params, options) {
        if (!sql.includes("pg_sleep")) return driver.execute(sql, params, options)
        let timer: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<ExecuteResult>((resolve) => {
          timer = setTimeout(() => {
            db.exec("INSERT INTO sumak_conf_rows (id, name) VALUES (77, 'late')")
            resolve({ affected: 1 })
          }, 1500)
        })
        return withSignal(options?.signal, late, () => {
          if (stops) clearTimeout(timer)
        })
      },
    }))
    const checked = run(cases, "abort.during")
    if (stops) await checked
    else {
      await expect(checked).rejects.toThrow(
        "rows written by a statement the driver says it stopped: expected [], got [77]",
      )
    }
  })

  it.each([
    ["keeps", true],
    ["forgets", false],
  ])("namedStatements on a server that %s the name", async (_, keeps) => {
    const can = mockCapabilities("pg", { transactions: "none", namedStatements: true })
    const names: string[] = []
    const cases = translated(pgDialect(), can, () => ({
      async query(sql, _params, options) {
        if (sql.includes("pg_prepared_statements")) return names.map((name) => ({ name }))
        if (keeps && options?.statementName !== undefined) names.push(options.statementName)
        return [{ one: 1 }]
      },
    }))
    const checked = run(cases, "capabilities.consistent")
    if (keeps) await checked
    else await expect(checked).rejects.toThrow("the name given: expected 1, got 0")
  })

  it("ignores the isolation level on MySQL", async () => {
    const isolation = ["READ UNCOMMITTED", "READ COMMITTED"] as const
    const cases = translated(
      mysqlDialect(),
      mockCapabilities("mysql", { isolation }),
      (driver) => ({
        transaction(fn) {
          // What REPEATABLE READ, the default, does to a second read.
          const read = new Map<string, ReturnType<Driver["query"]>>()
          return fn({
            ...driver,
            query(sql, params, options) {
              const known = read.get(sql) ?? driver.query(sql, params, options)
              read.set(sql, known)
              return known
            },
          })
        },
      }),
    )
    await expect(run(cases, "tx.options")).rejects.toThrow(
      'rows committed meanwhile, with {"isolation":"READ UNCOMMITTED"}: expected [1], got []',
    )
  })

  it.each([
    ["delivers the messages", (payload: string) => [payload], undefined],
    ["repeats a message", (payload: string) => [payload, payload], /^the messages: expected/],
    ["trims a message", (payload: string) => [payload.slice(0, 3)], /^the messages: expected/],
  ] as const)("listens and %s", async (_, delivered, message) => {
    const can = mockCapabilities("pg", { listen: true })
    const cases = translated(pgDialect(), can, (driver) => {
      const channels = new Map<string, Set<(payload: string) => void>>()
      return {
        connection: "single",
        async execute(sql, params, options) {
          if (!sql.includes("pg_notify")) return driver.execute(sql, params, options)
          const [channel, payload = "other"] = params as [string, string?]
          for (const listener of channels.get(channel) ?? []) delivered(payload).forEach(listener)
          return { affected: 1 }
        },
        async listen(channel, { onMessage }) {
          const listeners = channels.get(channel) ?? new Set()
          channels.set(channel, listeners.add(onMessage))
          return async () => void listeners.delete(onMessage)
        },
      }
    })
    const checked = run(cases, "listen.messages")
    if (message === undefined) await checked
    else await expect(checked).rejects.toThrow(message)
  })

  it("declares more parameters than its client takes", async () => {
    const limited = (most: number) =>
      contract(
        (d) => ({
          ...d,
          query: (sql, params, options) =>
            params.length > most
              ? Promise.reject(new Error("too many parameters"))
              : d.query(sql, params, options),
        }),
        { maxParameters: 12 },
      )
    await run(limited(12).cases, "params.roundtrip")
    await expect(run(limited(11).cases, "params.roundtrip")).rejects.toMatchObject({
      name: "DbError",
      cause: { message: "too many parameters" },
    })
  })

  it("does not give a connection back", async () => {
    let lent = 0
    const { cases } = contract((d) => ({
      ...pooled(d),
      pin: (fn) => (++lent > 2 ? new Promise(() => {}) : fn(d)),
    }))
    await expect(run(cases, "release.once")).rejects.toThrow(
      "a pinned connection: no answer after 5000 ms",
    )
  })
})
