import { describe, expectTypeOf, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { ChannelListener, ChannelMessage } from "../../src/index.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { serial } from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({ tables: { users: { id: serial().primaryKey() } } })

describe("db.listen()", () => {
  it("is there on PostgreSQL", () => {
    const run = () => sumak({ dialect: pgDialect(), schema }).listen("orders", {})
    expectTypeOf(run).returns.resolves.toEqualTypeOf<ChannelListener>()
    const read = async (listener: ChannelListener) => {
      for await (const message of listener) return message
      return undefined
    }
    expectTypeOf(read).returns.resolves.toEqualTypeOf<ChannelMessage | undefined>()
  })

  it("is refused by type on another database", () => {
    const run = () => {
      const db = sumak({ dialect: mysqlDialect(), schema })
      // @ts-expect-error MySQL has no LISTEN
      return db.listen("orders")
    }
    expectTypeOf(run).toBeFunction()
  })
})
