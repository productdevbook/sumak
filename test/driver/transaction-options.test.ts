import { describe, expect, it } from "vitest"

import type { TransactionOptions } from "../../src/driver/types.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import type { SQLDialect } from "../../src/types.ts"
import { recordingDriver, usersDb } from "./recording-driver.ts"

describe("transaction options the dialect cannot honour", () => {
  const cases: [SQLDialect, TransactionOptions, string][] = [
    ["sqlite", { isolation: "SERIALIZABLE" }, '"isolation"'],
    ["sqlite", { readOnly: true }, '"readOnly"'],
    ["sqlite", { deferrable: true }, '"deferrable"'],
    ["sqlite", { consistentSnapshot: true }, '"consistentSnapshot"'],
    ["pg", { isolation: "SNAPSHOT" }, 'isolation: "SNAPSHOT"'],
    ["pg", { consistentSnapshot: true }, '"consistentSnapshot"'],
    ["pg", { locking: "IMMEDIATE" }, '"locking"'],
    ["mysql", { isolation: "SNAPSHOT" }, 'isolation: "SNAPSHOT"'],
    ["mysql", { deferrable: true }, '"deferrable"'],
    ["mysql", { locking: "IMMEDIATE" }, '"locking"'],
    ["mssql", { readOnly: true }, '"readOnly"'],
    ["mssql", { deferrable: true }, '"deferrable"'],
    ["mssql", { consistentSnapshot: true }, '"consistentSnapshot"'],
    ["mssql", { locking: "IMMEDIATE" }, '"locking"'],
  ]

  it.each(cases)("%s refuses %o before sending anything", async (dialect, options, name) => {
    const driver = recordingDriver("single")
    const error = await usersDb(dialect, driver)
      .transaction(async () => 1, options)
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UnsupportedDialectFeatureError)
    expect((error as Error).message).toBe(
      `transaction option ${name} is not supported in ${dialect}`,
    )
    expect(driver.sql).toEqual([])
  })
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
