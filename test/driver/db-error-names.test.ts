import { describe, expect, it } from "vitest"

import { integer, serial, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"
import { clientError, dialects, rejection } from "../helpers/errors.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      userName: varchar(50).notNull(),
      orgId: integer(),
      nickName: text().name("nick"),
    },
  },
})

const failing = (dialect: SQLDialect, error: Error) => {
  const fail = async (): Promise<never> => {
    throw error
  }
  const driver = mockDriver(dialect, { connection: "single", query: fail, execute: fail })
  return sumak({ dialect: dialects[dialect](), driver, schema })
}

describe("DbError.columns are keys of the schema", () => {
  const cases: [SQLDialect, Error, string[]][] = [
    [
      "pg",
      clientError("no", { code: "23505", table: "users", detail: "Key (org_id, nick)=(1, a) x." }),
      ["orgId", "nickName"],
    ],
    ["pg", clientError("no", { code: "23502", table: "users", column: "user_name" }), ["userName"]],
    [
      "sqlite",
      clientError("UNIQUE constraint failed: users.org_id, users.nick", {
        code: "SQLITE_CONSTRAINT_UNIQUE",
      }),
      ["orgId", "nickName"],
    ],
    [
      "mssql",
      clientError(
        "Cannot insert the value NULL into column 'user_name', table 'shop.dbo.users'; column does not allow nulls. INSERT fails.",
        { number: 515 },
      ),
      ["userName"],
    ],
    ["pg", clientError("no", { code: "23502", table: "users", column: "made_up" }), ["made_up"]],
    [
      "pg",
      clientError("no", { code: "23502", table: "other", column: "user_name" }),
      ["user_name"],
    ],
    ["mysql", clientError("Column 'user_name' cannot be null", { errno: 1048 }), ["user_name"]],
  ]

  it.each(cases)("%s: %s gives %j", async (dialect, error, columns) => {
    const run = failing(dialect, error).selectFrom("users").select("id").many()
    expect(await rejection(run)).toMatchObject({ columns })
  })

  it("inside a transaction too", async () => {
    const error = clientError("no", { code: "23502", table: "users", column: "user_name" })
    const driver = mockDriver("pg", {
      connection: "single",
      async query(): Promise<never> {
        throw error
      },
      execute: async () => ({ affected: 0 }),
    })
    const db = sumak({ dialect: dialects.pg(), driver, schema })
    const run = db.transaction((trx) => trx.selectFrom("users").select("id").many())
    expect(await rejection(run)).toMatchObject({ columns: ["userName"], cause: error })
  })

  it("finds a table of a named schema by its bare name", async () => {
    const billing = defineSchema({
      casing: "snake_case",
      schemas: ["billing"],
      tables: { "billing.invoices": { id: serial().primaryKey(), dueDate: text().notNull() } },
    })
    const error = clientError("no", { code: "23502", table: "invoices", column: "due_date" })
    const fail = async (): Promise<never> => {
      throw error
    }
    const driver = mockDriver("pg", { connection: "single", query: fail, execute: fail })
    const db = sumak({ dialect: dialects.pg(), driver, schema: billing })
    const run = db.selectFrom("billing.invoices").select("id").many()
    expect(await rejection(run)).toMatchObject({ columns: ["dueDate"], table: "invoices" })
  })
})
