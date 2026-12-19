import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    accounts: { id: serial().primaryKey(), fullName: text(), updatedAt: timestamp() },
    staging: { accountId: integer(), fullName: text(), seenAt: timestamp() },
  },
})

const merge = (dialect: "pg" | "mssql") =>
  sumak({ dialect: dialect === "pg" ? pgDialect() : mssqlDialect(), schema })
    .mergeInto("accounts")
    .using("staging", "s", ({ accounts, s }) => s.accountId.eq(accounts.id))
    .whenMatched()
    .update(({ s }) => ({ fullName: s.fullName, updatedAt: s.seenAt }))
    .whenNotMatched()
    .insert(({ s }) => ({ id: s.accountId, fullName: s.fullName }))
    .toSQL().sql

describe("MERGE prints database names", () => {
  it("maps the source alias, the set list and the insert list on PostgreSQL", () => {
    expect(merge("pg")).toBe(
      'MERGE INTO "accounts" USING "staging" AS "s" ON ("s"."account_id" = "accounts"."id") WHEN MATCHED THEN UPDATE SET "full_name" = "s"."full_name", "updated_at" = "s"."seen_at" WHEN NOT MATCHED THEN INSERT ("id", "full_name") VALUES ("s"."account_id", "s"."full_name")',
    )
  })

  it("maps them on SQL Server", () => {
    expect(merge("mssql")).toBe(
      "MERGE INTO [accounts] USING [staging] AS [s] ON ([s].[account_id] = [accounts].[id]) WHEN MATCHED THEN UPDATE SET [full_name] = [s].[full_name], [updated_at] = [s].[seen_at] WHEN NOT MATCHED THEN INSERT ([id], [full_name]) VALUES ([s].[account_id], [s].[full_name]);",
    )
  })
})
