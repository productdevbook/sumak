import { describe, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { bigint, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type {
  InferInsertModel,
  InferSelectModel,
  InferUpdateModel,
} from "../../src/schema/types.ts"
import { sumak } from "../../src/sumak.ts"

const accounts = {
  id: integer().generatedAlwaysAsIdentity().primaryKey(),
  ticketNo: bigint().generatedByDefaultAsIdentity(),
  seq: serial(),
  ownerName: text().notNull(),
}
const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: { accounts } }) })

function typeOnly(_check: () => void): void {}

describe("identity column types", () => {
  it("ALWAYS is absent from insert and update, BY DEFAULT is optional on insert", () => {
    expectTypeOf<keyof InferInsertModel<typeof accounts>>().toEqualTypeOf<
      "ticketNo" | "seq" | "ownerName"
    >()
    expectTypeOf<InferInsertModel<typeof accounts>["ownerName"]>()
      .extract<string>()
      .toEqualTypeOf<string>()
    expectTypeOf<Partial<InferInsertModel<typeof accounts>>>().toHaveProperty("ticketNo")
    expectTypeOf<keyof InferUpdateModel<typeof accounts>>().toEqualTypeOf<
      "ticketNo" | "seq" | "ownerName"
    >()
  })

  it("the select type is the integer's, and not null", () => {
    expectTypeOf<InferSelectModel<typeof accounts>>().toEqualTypeOf<{
      id: number
      ticketNo: bigint
      seq: number
      ownerName: string
    }>()
  })

  it("the insert builder rejects an ALWAYS column and overridingSystemValue() accepts it", () => {
    typeOnly(() => {
      db.insertInto("accounts").values({ ownerName: "Ada" })
      db.insertInto("accounts").values({ ticketNo: 5, ownerName: "Ada" })
      // @ts-expect-error id is generated always
      db.insertInto("accounts").values({ id: 1, ownerName: "Ada" })
      db.insertInto("accounts").overridingSystemValue().values({ id: 1, ownerName: "Ada" })
      db.insertInto("accounts").overridingSystemValue().values({ ownerName: "Ada" })
      // @ts-expect-error a wrong type is still wrong
      db.insertInto("accounts").overridingSystemValue().values({ id: "1", ownerName: "Ada" })
      expectTypeOf(
        db.insertInto("accounts").overridingSystemValue().returning("id").many,
      ).returns.toEqualTypeOf<Promise<{ id: number }[]>>()
    })
  })

  it("the update builder rejects an ALWAYS column", () => {
    typeOnly(() => {
      db.update("accounts").set({ ticketNo: 1 })
      // @ts-expect-error id is generated always
      db.update("accounts").set({ id: 1 })
    })
  })
})
