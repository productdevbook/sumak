import { describe, expect, it } from "vitest"

import type { TransactionOptions } from "../../src/driver/types.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import type { SQLDialect } from "../../src/types.ts"
import { recordingDriver, usersDb } from "./recording-driver.ts"

describe("transaction options the dialect cannot honour", () => {
  const cases: [SQLDialect, TransactionOptions, string, string][] = [
    ["sqlite", { isolation: "SERIALIZABLE" }, '"isolation"', "pg, mysql, mariadb or mssql"],
    ["sqlite", { readOnly: true }, '"readOnly"', "pg, mysql or mariadb"],
    ["sqlite", { deferrable: true }, '"deferrable"', "pg"],
    ["sqlite", { consistentSnapshot: true }, '"consistentSnapshot"', "mysql or mariadb"],
    ["pg", { isolation: "SNAPSHOT" }, 'isolation: "SNAPSHOT"', "mssql"],
    ["pg", { consistentSnapshot: true }, '"consistentSnapshot"', "mysql or mariadb"],
    ["pg", { locking: "IMMEDIATE" }, '"locking"', "sqlite"],
    ["mysql", { isolation: "SNAPSHOT" }, 'isolation: "SNAPSHOT"', "mssql"],
    ["mysql", { deferrable: true }, '"deferrable"', "pg"],
    ["mysql", { locking: "IMMEDIATE" }, '"locking"', "sqlite"],
    ["mssql", { readOnly: true }, '"readOnly"', "pg, mysql or mariadb"],
    ["mssql", { deferrable: true }, '"deferrable"', "pg"],
    ["mssql", { consistentSnapshot: true }, '"consistentSnapshot"', "mysql or mariadb"],
    ["mssql", { locking: "IMMEDIATE" }, '"locking"', "sqlite"],
  ]

  it.each(cases)(
    "%s refuses %o before sending anything",
    async (dialect, options, name, engines) => {
      const driver = recordingDriver("single")
      const error = await usersDb(dialect, driver)
        .transaction(async () => 1, options)
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(UnsupportedDialectFeatureError)
      expect((error as Error).message).toBe(
        `transaction option ${name} is not supported in ${dialect}. Run on ${engines}.`,
      )
      expect(driver.sql).toEqual([])
    },
  )
})

describe("transaction options on a single-connection driver", () => {
  const cases: [SQLDialect, TransactionOptions, string[]][] = [
    ["pg", {}, ["BEGIN", "COMMIT"]],
    [
      "pg",
      { isolation: "SERIALIZABLE", readOnly: true, deferrable: true },
      ["BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE", "COMMIT"],
    ],
    ["pg", { readOnly: false }, ["BEGIN READ WRITE", "COMMIT"]],
    ["mysql", {}, ["START TRANSACTION", "COMMIT"]],
    [
      "mysql",
      { isolation: "SERIALIZABLE", readOnly: true, consistentSnapshot: true },
      [
        "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
        "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY",
        "COMMIT",
      ],
    ],
    ["sqlite", {}, ["BEGIN IMMEDIATE", "COMMIT"]],
    ["sqlite", { locking: "DEFERRED", readOnly: false }, ["BEGIN DEFERRED", "COMMIT"]],
    ["mssql", {}, ["BEGIN TRANSACTION", "COMMIT TRANSACTION"]],
    [
      "mssql",
      { isolation: "SNAPSHOT" },
      [
        "SET TRANSACTION ISOLATION LEVEL SNAPSHOT",
        "BEGIN TRANSACTION",
        "COMMIT TRANSACTION",
        "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
      ],
    ],
  ]

  it.each(cases)("%s %o", async (dialect, options, expected) => {
    const driver = recordingDriver("single")
    await usersDb(dialect, driver).transaction(async () => {}, options)
    expect(driver.sql).toEqual(expected)
  })
})

describe("transaction options on a driver with transaction()", () => {
  it("receives every option and the signal", async () => {
    const inner = recordingDriver()
    const seen: unknown[] = []
    const signal = new AbortController().signal
    const options = {
      isolation: "SERIALIZABLE",
      readOnly: true,
      deferrable: true,
      signal,
    } as const
    const db = usersDb("pg", {
      ...inner,
      transaction: (fn, o) => {
        seen.push(o)
        return fn(inner)
      },
    })
    await db.transaction(async () => {}, options)
    expect(seen).toEqual([options])
  })
})
