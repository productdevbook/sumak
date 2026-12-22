import { describe, expect, it } from "vitest"

import {
  printWarnings,
  readLive,
  removalList,
  requireDestructive,
} from "../../src/cli/commands/live.ts"
import type { CliEnvironment } from "../../src/cli/config.ts"
import { openContext } from "../../src/cli/context.ts"
import { CliError } from "../../src/cli/errors.ts"
import { createOutput } from "../../src/cli/output.ts"
import type { Driver } from "../../src/driver/types.ts"
import type { LiveSchema } from "../../src/migrate/live.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { mockDriver } from "../helpers/driver.ts"
import { cliConfig, recordingIo } from "./cli-config.ts"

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
  it("writes each warning to stderr", () => {
    const io = recordingIo()
    printWarnings(createOutput(io), live([], ["one", "two"]))
    expect(io.err).toBe("warning: one\nwarning: two\n")
    expect(io.out).toBe("")
  })
})

describe("readLive", () => {
  const read = async (
    dialect: "mysql" | "mssql",
    tables: string[],
    migrate?: CliEnvironment["migrate"],
  ) => {
    const driver: Driver = mockDriver(dialect, {
      connection: "single",
      async query(sql) {
        if (/DATABASE\(\)/.test(sql)) return [{ db: "app" }]
        return tables.map((name) => ({ name, TABLE_NAME: name, table_name: name }))
      },
      async execute() {
        return { affected: 0 }
      },
    })
    const config = cliConfig({
      dialect,
      driver: () => driver,
      schema: () => defineSchema({ tables: { t: { id: serial().primaryKey() } } }),
      ...(migrate === undefined ? {} : { migrate }),
    })
    const ctx = await openContext(config, recordingIo())
    return readLive(ctx, await ctx.connect(), ctx.desired, {})
  }

  it.each(["mysql", "mssql"] as const)("treats an empty %s database as before", async (dialect) => {
    expect(await read(dialect, [])).toEqual({ before: {}, removals: [], warnings: [] })
  })

  it("passes migrate.exclude of the config to the reader", async () => {
    await expect(read("mysql", [], { exclude: ["t"] })).rejects.toThrow(
      'the schema declares the table "t", which the exclude pattern "t" leaves out',
    )
  })
})
