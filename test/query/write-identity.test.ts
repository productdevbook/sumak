import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { GeneratedColumnError } from "../../src/errors.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    accounts: {
      id: integer().generatedAlwaysAsIdentity().primaryKey(),
      ticketNo: integer().generatedByDefaultAsIdentity(),
      ownerName: text().notNull(),
    },
  },
})
const db = sumak({ dialect: pgDialect(), schema })

describe("writing an identity column", () => {
  it("leaves out the identity columns the database numbers", () => {
    expect(db.insertInto("accounts").values({ ownerName: "Ada" }).toSQL()).toEqual({
      sql: 'INSERT INTO "accounts" ("owner_name") VALUES ($1)',
      params: ["Ada"],
    })
  })

  it("an ALWAYS column in an INSERT throws GeneratedColumnError when the statement is built", () => {
    const query = db
      .insertInto("accounts")
      // @ts-expect-error id is generated always
      .values({ id: 1, ownerName: "Ada" })
    expect(() => query.toSQL()).toThrow(GeneratedColumnError)
    expect(() => query.toSQL()).toThrow('"id" of "accounts" is generated and cannot be written')
  })

  it("overridingSystemValue() lets an INSERT write it", () => {
    expect(
      db.insertInto("accounts").overridingSystemValue().values({ id: 7, ownerName: "Ada" }).toSQL(),
    ).toEqual({
      sql: 'INSERT INTO "accounts" ("id", "owner_name") OVERRIDING SYSTEM VALUE VALUES ($1, $2)',
      params: [7, "Ada"],
    })
  })

  it("overridingUserValue() does not", () => {
    const query = db
      .insertInto("accounts")
      .overridingUserValue()
      // @ts-expect-error id is generated always
      .values({ id: 7, ownerName: "Ada" })
    expect(() => query.toSQL()).toThrow(GeneratedColumnError)
  })

  it("a BY DEFAULT column is accepted by INSERT and UPDATE", () => {
    expect(db.insertInto("accounts").values({ ticketNo: 5, ownerName: "Ada" }).toSQL().sql).toBe(
      'INSERT INTO "accounts" ("ticket_no", "owner_name") VALUES ($1, $2)',
    )
    expect(
      db
        .update("accounts")
        .set({ ticketNo: 6 })
        .where(({ accounts }) => accounts.id.eq(1))
        .toSQL(),
    ).toEqual({
      sql: 'UPDATE "accounts" SET "ticket_no" = $1 WHERE ("id" = $2)',
      params: [6, 1],
    })
  })

  it("an ALWAYS column cannot be updated, not even with overriding", () => {
    expect(() =>
      db
        .update("accounts")
        // @ts-expect-error id is generated always
        .set({ id: 2 }),
    ).toThrow(GeneratedColumnError)
    expect(() =>
      db
        .insertInto("accounts")
        .values({ ownerName: "Ada" })
        .onConflict(["id"])
        // @ts-expect-error id is generated always
        .doUpdate({ id: 2 }),
    ).toThrow(GeneratedColumnError)
  })

  it("returns the generated value", () => {
    expect(
      db.insertInto("accounts").values({ ownerName: "Ada" }).returning("id", "ticketNo").toSQL()
        .sql,
    ).toBe(
      'INSERT INTO "accounts" ("owner_name") VALUES ($1) RETURNING "id", "ticket_no" AS "ticketNo"',
    )
  })
})
