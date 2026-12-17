import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  printWarnings,
  readLive,
  removalList,
  requireDestructive,
} from "../../src/cli/commands/live.ts"
import type { SumakConfig } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import { resolveSchema } from "../../src/cli/schema-source.ts"
import type { Driver } from "../../src/driver/types.ts"
import type { LiveSchema } from "../../src/migrate/live.ts"
import { serial } from "../../src/schema/column.ts"

const live = (removals: string[], warnings: string[] = []): LiveSchema => ({
  before: {},
  removals,
  warnings,
})

describe("requireDestructive", () => {
  it("passes when nothing would be dropped", () => {
    expect(() => requireDestructive(live([]), false)).not.toThrow()
  })

  it("passes with --allow-destructive", () => {
    expect(() => requireDestructive(live(["table t"]), true)).not.toThrow()
  })

  it("throws a CliError that lists every removal", () => {
    const run = () => requireDestructive(live(["table t", "column u.c"]), false)
    expect(run).toThrow(CliError)
    expect(run).toThrow(/table t\n {2}- column u\.c/)
    expect(run).toThrow("nothing was changed")
  })
})

describe("removalList", () => {
  it("prints one bullet per removal", () => {
    expect(removalList(live(["a", "b"]))).toBe("  - a\n  - b")
  })
})

describe("printWarnings", () => {
  let written: string
  beforeEach(() => {
    written = ""
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      written += chunk
      return true
    }) as typeof process.stderr.write)
  })
  afterEach(() => vi.restoreAllMocks())

  it("writes each warning to stderr", () => {
    printWarnings(live([], ["one", "two"]))
    expect(written).toBe("warning: one\nwarning: two\n")
  })
})

describe("readLive on MySQL and MSSQL", () => {
  const driverWith = (tables: string[]): Driver => {
    let first = true
    return {
      async query() {
        if (!first) return []
        first = false
        return tables.map((t) => ({ table_name: t, TABLE_NAME: t, name: t }))
      },
      async execute() {
        return { affected: 0 }
      },
    }
  }

  const read = async (dialect: "mysql" | "mssql", tables: string[]) => {
    const driver = driverWith(tables)
    const config: SumakConfig = {
      dialect,
      driver: () => driver,
      schema: () => ({ tables: { t: { id: serial() } } }),
    }
    const { db, desired } = await resolveSchema(config, driver)
    return readLive(config, db, driver, desired)
  }

  it.each(["mysql", "mssql"] as const)("treats an empty %s database as before", async (dialect) => {
    expect(await read(dialect, [])).toEqual({ before: {}, removals: [], warnings: [] })
  })

  it.each(["mysql", "mssql"] as const)("refuses a non-empty %s database", async (dialect) => {
    const error = await read(dialect, ["legacy"]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect((error as Error).message).toContain(
      `migrating a non-empty database is not supported yet on ${dialect}`,
    )
  })
})
