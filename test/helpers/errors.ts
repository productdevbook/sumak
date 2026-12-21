import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import type { ErrorOptions } from "../../src/driver/wrap-error.ts"
import { DbError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "./driver.ts"

export const dialects: Record<SQLDialect, () => Dialect> = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: () => sqliteDialect(),
  mssql: () => mssqlDialect(),
}

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), email: text(), age: integer() },
  },
})

/** An error as a client makes it: a message and fields of its own. */
export const clientError = (message: string, fields: object = {}): Error =>
  Object.assign(new Error(message), fields)

/** An instance whose every statement fails with `error`. */
export function failingDb(
  dialect: SQLDialect,
  error: unknown,
  errors?: ErrorOptions,
  errorInfo?: Driver["errorInfo"],
) {
  const fail = async (): Promise<never> => {
    throw error
  }
  const driver = mockDriver(dialect, {
    connection: "single",
    query: fail,
    execute: fail,
    stream: () => ({ [Symbol.asyncIterator]: () => ({ next: fail }) }),
    ...(errorInfo ? { errorInfo } : {}),
  })
  return sumak({
    dialect: dialects[dialect](),
    driver,
    schema,
    ...(errors ? { errors } : {}),
  })
}

export async function rejection(run: Promise<unknown>): Promise<unknown> {
  try {
    await run
  } catch (error) {
    return error
  }
  throw new Error("nothing was rejected")
}

/** What a statement that failed with `error` rejects with. */
export async function dbErrorOf(
  dialect: SQLDialect,
  error: unknown,
  errorInfo?: Driver["errorInfo"],
): Promise<DbError> {
  const db = failingDb(dialect, error, undefined, errorInfo)
  const wrapped = await rejection(db.selectFrom("users").select("id").many())
  if (!(wrapped instanceof DbError)) throw wrapped
  return wrapped
}
