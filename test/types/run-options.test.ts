import { describe, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type {
  Driver,
  DriverCallOptions,
  DriverTransactionOptions,
  RunOptions,
} from "../../src/driver/types.ts"
import type { Driver as PublicDriver, RunOptions as PublicRunOptions } from "../../src/index.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { serial, text } from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
  }),
})

describe("one set of run options", () => {
  it("has signal, timeoutMs and label", () => {
    expectTypeOf<RunOptions>().toEqualTypeOf<{
      signal?: AbortSignal
      timeoutMs?: number
      label?: string
    }>()
    expectTypeOf<PublicRunOptions>().toEqualTypeOf<RunOptions>()
  })

  it("is what every method that runs a statement takes", () => {
    const users = db.selectFrom("users").select("id")
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof users.many>[0]>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof users.one>[0]>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof users.first>[0]>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof users.stream>[0]>()

    const insert = db.insertInto("users").values({ name: "a" })
    const update = db.update("users").set({ name: "a" }).allRows()
    const remove = db.deleteFrom("users").allRows()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof insert.exec>[0]>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof update.exec>[0]>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof remove.exec>[0]>()

    const compiled = users.toCompiled<{}>()
    const prepared = db.prepared(compiled)
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof compiled.many>[1]>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof compiled.one>[1]>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof compiled.first>[1]>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof compiled.run>[1]>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof prepared.many>[1]>()

    expectTypeOf(db.executeCompiled).parameter(1).toEqualTypeOf<RunOptions | undefined>()
    expectTypeOf(db.executeCompiledNoRows).parameter(1).toEqualTypeOf<RunOptions | undefined>()
    expectTypeOf<RunOptions>().toExtend<Parameters<typeof db.transaction>[1]>()
  })

  it("is what a driver receives", () => {
    expectTypeOf<DriverCallOptions>().toExtend<RunOptions>()
    expectTypeOf<DriverTransactionOptions>().toExtend<RunOptions>()
  })
})

describe("Driver", () => {
  it("does not compile without capabilities", () => {
    const methods = { query: async () => [], execute: async () => ({ affected: 0 }) }
    // @ts-expect-error capabilities is required
    const driver: PublicDriver = methods
    void driver
    expectTypeOf<Driver["capabilities"]>().not.toBeNullable()
  })
})
