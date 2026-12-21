import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver, DriverCapabilities } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { mssqlDriver } from "../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import {
  ConnectionNotSupportedError,
  InvalidConfigError,
  ParameterLimitError,
  UnsupportedDialectFeatureError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockCapabilities, mockDriver } from "../helpers/driver.ts"
import { mockPgPool } from "./recording-driver.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})
const dialects: Record<SQLDialect, () => Dialect> = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: () => sqliteDialect(),
  mssql: () => mssqlDialect(),
}
const open = (driver: Driver, dialect: SQLDialect = "pg") =>
  sumak({ dialect: dialects[dialect](), driver, schema })

function recording(
  over: Partial<DriverCapabilities> = {},
  more: Partial<Driver> = {},
  dialect: SQLDialect = "pg",
): Driver & { sql: string[] } {
  const sql: string[] = []
  return {
    sql,
    connection: "single",
    capabilities: mockCapabilities(dialect, over),
    async query(text) {
      sql.push(text)
      return []
    },
    async execute(text) {
      sql.push(text)
      return { affected: 0 }
    },
    ...more,
  }
}

const configError = (make: () => unknown): InvalidConfigError => {
  try {
    make()
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidConfigError)
    return error as InvalidConfigError
  }
  throw new Error("nothing was thrown")
}

describe("sumak() checks the driver", () => {
  it("refuses a driver that declares nothing", () => {
    const { capabilities: _, ...driver } = recording()
    const error = configError(() => open(driver as unknown as Driver))
    expect(error.message).toBe(
      "this driver declares no capabilities; see the 0.8 section of MIGRATION.md",
    )
    expect(error.option).toBe("driver.capabilities")
  })

  const query = async () => {
    throw new Error("not used")
  }
  const shipped: Record<SQLDialect, [string, () => Driver, string]> = {
    pg: ["pgDriver", () => pgDriver({ query }), "pg"],
    mysql: ["mysql2Driver", () => mysql2Driver({ query }), "mysql2"],
    sqlite: [
      "betterSqlite3Driver",
      () => betterSqlite3Driver({ exec() {} } as never),
      "better-sqlite3",
    ],
    mssql: ["mssqlDriver", () => mssqlDriver({} as never), "mssql"],
  }
  const names = Object.keys(shipped) as SQLDialect[]

  it.each(names.flatMap((d) => names.filter((o) => o !== d).map((o) => [d, o] as const)))(
    "refuses the %s adapter with the %s dialect, and names the one to import",
    (own, other) => {
      const [name, make] = shipped[own]
      const [right, , entry] = shipped[other]
      const error = configError(() => open(make(), other))
      expect(error.message).toBe(
        `${name} used with ${other}Dialect(); import ${right} from "sumak/drivers/${entry}"`,
      )
      expect(error.option).toBe("driver.capabilities")
    },
  )

  it.each(names)("accepts the %s adapter with its own dialect", (dialect) => {
    expect(() => open(shipped[dialect][1](), dialect)).not.toThrow()
  })

  it("names the dialects of a driver without a name", () => {
    expect(configError(() => open(recording(), "mysql")).message).toBe(
      "this driver is for pg but the dialect is mysql",
    )
  })

  const stream = async function* () {}
  it.each([
    [{ stream: "interleaved" }, {}, 'declares stream: "interleaved" but has no stream()'],
    [{ stream: "exclusive" }, {}, 'declares stream: "exclusive" but has no stream()'],
    [{ stream: false }, { stream }, "declares stream: false but has stream()"],
    [{ copy: true }, {}, "declares copy: true but has no copy()"],
    [{ transactions: "batch" }, {}, 'declares transactions: "batch" but has no batch()'],
    [
      { transactions: "interactive" },
      { connection: "pooled" },
      'declares transactions: "interactive" but may run statements on several connections; implement Driver.transaction() or declare connection: "single"',
    ],
  ] as [Partial<DriverCapabilities>, Partial<Driver>, string][])(
    "refuses %o with %o",
    (over, more, message) => {
      const error = configError(() => open(recording(over, more)))
      expect(error.message).toBe(`this driver ${message}`)
      expect(error.option).toBe("driver.capabilities")
      const named = configError(() => open(recording(over, { ...more, name: "myDriver" })))
      expect(named.message).toBe(`myDriver ${message}`)
    },
  )

  it("takes the lower of the two parameter limits", () => {
    const db = open(recording({ maxParameters: 2 }))
    const read = (ids: number[]) =>
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.id.in(ids))
        .toSQL()
    expect(() => read([1, 2])).not.toThrow()
    expect(() => read([1, 2, 3])).toThrow(ParameterLimitError)
  })
})

describe("what a driver cannot do is refused before it receives anything", () => {
  const name = "neonHttpDriver"
  const refused = async (driver: Driver & { sql: string[] }, run: () => Promise<unknown>) => {
    const error = await run().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(error).toMatchObject({ code: "SUMAK_DRIVER_UNSUPPORTED", driver: driver.name })
    return error as UnsupportedDriverFeatureError
  }

  it("a transaction", async () => {
    const batching = recording({ transactions: "batch" }, { name, batch: async () => [] })
    const first = await refused(batching, () => open(batching).transaction(async () => {}))
    expect(first.message).toBe("transactions are not supported by neonHttpDriver; use db.batch()")
    expect(first.feature).toBe("transactions")
    const none = recording({ transactions: "none" }, { name })
    const second = await refused(none, () => open(none).transaction(async () => {}))
    expect(second.message).toBe("transactions are not supported by neonHttpDriver")
    expect([batching.sql, none.sql]).toEqual([[], []])
  })

  it("a savepoint", async () => {
    const driver = recording({ savepoints: false }, { name })
    const error = await refused(driver, () =>
      open(driver).transaction((trx) => trx.transaction(async () => {})),
    )
    expect(error.message).toBe("savepoints are not supported by neonHttpDriver")
    expect(error.feature).toBe("savepoints")
    expect(driver.sql).toEqual(["BEGIN", "ROLLBACK"])
  })

  it("an isolation level, after the dialect has had its say", async () => {
    const driver = recording({ isolation: ["READ COMMITTED"] }, { name })
    const error = await refused(driver, () =>
      open(driver).transaction(async () => {}, { isolation: "SERIALIZABLE" }),
    )
    expect(error.message).toBe('isolation level "SERIALIZABLE" is not supported by neonHttpDriver')
    expect(error.feature).toBe("isolation")
    await expect(
      open(driver).transaction(async () => {}, { isolation: "SNAPSHOT" }),
    ).rejects.toBeInstanceOf(UnsupportedDialectFeatureError)
    expect(driver.sql).toEqual([])
    await open(driver).transaction(async () => {}, { isolation: "READ COMMITTED" })
    expect(driver.sql).toHaveLength(2)
  })

  it("a stream, at the first read", async () => {
    const driver = recording({}, { name })
    const rows = open(driver).selectFrom("users").select("id").stream()[Symbol.asyncIterator]()
    const error = await refused(driver, () => rows.next())
    expect(error.message).toBe("streaming is not supported by neonHttpDriver")
    expect(error.feature).toBe("stream")
    expect(driver.sql).toEqual([])
  })

  it("a statement timeout", async () => {
    const driver = recording({ cancel: "none" }, { name })
    const error = await refused(driver, () =>
      open(driver).selectFrom("users").select("id").many({ timeoutMs: 100 }),
    )
    expect(error.message).toBe("statement timeouts are not supported by neonHttpDriver")
    expect(error.feature).toBe("timeoutMs")
    expect(driver.sql).toEqual([])
    await open(driver).selectFrom("users").select("id").many({ timeoutMs: 0 })
    expect(driver.sql).toHaveLength(1)
  })

  it("session settings", async () => {
    const driver = recording({}, { name })
    const error = await refused(driver, () =>
      open(driver).transaction(async () => {}, { settings: { "app.id": "1" } } as never),
    )
    expect(error.message).toBe("session settings are not supported by neonHttpDriver")
    expect(error.feature).toBe("settings")
    expect(driver.sql).toEqual([])
  })

  it('a driver without a name is "this driver"', async () => {
    const driver = recording({ transactions: "none" })
    const error = await refused(driver, () => open(driver).transaction(async () => {}))
    expect(error.message).toBe("transactions are not supported by this driver")
    expect(error.driver).toBeUndefined()
  })

  it("db.connection() keeps its own error", async () => {
    const driver = recording({ transactions: "none" }, { connection: "pooled" })
    const error = await open(driver)
      .connection(async () => {})
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ConnectionNotSupportedError)
    expect(error).toMatchObject({ code: "SUMAK_CONNECTION_UNSUPPORTED" })
  })
})

describe("what the shipped adapters declare", () => {
  it("pg stops a statement on the server when it can open a second connection", () => {
    const cancelOf = (driver: Driver) => driver.capabilities.cancel
    const pool = { ...mockPgPool(), options: {}, Client: class {} as never }
    const client = { query: pool.query }
    expect(cancelOf(pgDriver(pool))).toBe("server")
    expect(cancelOf(pgDriver(pool, { cancel: "local" }))).toBe("local")
    expect(cancelOf(pgDriver(client))).toBe("local")
    expect(cancelOf(pgDriver(client, { cancelClient: () => ({}) as never }))).toBe("server")
  })

  it("mysql2 needs cancelConnection for it", () => {
    const client = { query: async () => [[], []] as never }
    expect(mysql2Driver(client).capabilities.cancel).toBe("local")
    expect(
      mysql2Driver(client, { cancelConnection: () => ({}) as never }).capabilities.cancel,
    ).toBe("server")
  })

  it("the driver of a transaction says the same as the one it came from", async () => {
    const driver = pgDriver(mockPgPool())
    await driver.transaction!(async (tx) => {
      expect(tx.capabilities).toEqual(driver.capabilities)
      expect(tx.name).toBe("pgDriver")
    }, {})
  })

  it("a mock follows its methods", () => {
    const base = { query: async () => [], execute: async () => ({ affected: 0 }) }
    expect(mockDriver("pg", { ...base }).capabilities.transactions).toBe("none")
    expect(mockDriver("pg", { ...base, connection: "single" }).capabilities.transactions).toBe(
      "interactive",
    )
  })
})
