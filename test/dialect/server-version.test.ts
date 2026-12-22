import { describe, expect, it } from "vitest"

import { serverVersion } from "../../src/dialect/version.ts"
import type { Engine } from "../../src/dialect/version.ts"

describe("serverVersion", () => {
  it.each<[Engine, string, number, number]>([
    ["pg", "15.20 (Debian 15.20-1.pgdg120+1)", 15, 20],
    ["pg", "18beta1", 18, 0],
    ["mysql", "8.4.3", 8, 4],
    ["mysql", "9.7.0-log", 9, 7],
    ["mariadb", "10.11.6-MariaDB-1:10.11.6+maria~ubu2204", 10, 11],
    ["mariadb", "5.5.5-11.4.2-MariaDB", 11, 4],
    ["sqlite", "3.45.1", 3, 45],
    ["mssql", "16.0.4236.2", 2022, 0],
  ])("reads the %s version %s", (engine, reported, major, minor) => {
    expect(serverVersion(engine, reported)).toEqual({ raw: reported, major, minor })
  })

  it("knows no version in other text, or in a product version without a year", () => {
    expect(serverVersion("pg", "devel")).toBeUndefined()
    expect(serverVersion("mssql", "99.0.1")).toBeUndefined()
  })
})
