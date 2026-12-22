import { describe, expect, it } from "vitest"

import type { DbErrorKind } from "../../src/errors.ts"
import { SumakError } from "../../src/errors.ts"
import type { SQLDialect } from "../../src/types.ts"
import { clientError, dbErrorOf, failingDb, rejection } from "../helpers/errors.ts"

const texts: Record<DbErrorKind, [string, string]> = {
  unique: ["SUMAK_DB_UNIQUE", "unique constraint violated"],
  foreignKey: ["SUMAK_DB_FOREIGN_KEY", "foreign key constraint violated"],
  notNull: ["SUMAK_DB_NOT_NULL", "not-null constraint violated"],
  check: ["SUMAK_DB_CHECK", "check constraint violated"],
  serialization: ["SUMAK_DB_SERIALIZATION", "transaction could not be serialized"],
  deadlock: ["SUMAK_DB_DEADLOCK", "deadlock detected"],
  timeout: ["SUMAK_DB_TIMEOUT", "statement timed out"],
  cancelled: ["SUMAK_DB_CANCELLED", "statement was cancelled"],
  connection: ["SUMAK_DB_CONNECTION", "connection failed"],
  unknown: ["SUMAK_DB_UNKNOWN", "database error"],
}

type Case = [DbErrorKind, string | number, string?]
const codes: Record<SQLDialect, Case[]> = {
  pg: [
    ["unique", "23505"],
    ["foreignKey", "23503"],
    ["notNull", "23502"],
    ["check", "23514"],
    ["check", "23P01"],
    ["serialization", "40001"],
    ["deadlock", "40P01"],
    ["timeout", "55P03", "canceling statement due to lock timeout"],
    ["timeout", "57014", "canceling statement due to statement timeout"],
    ["cancelled", "57014", "canceling statement due to user request"],
    ["connection", "08000"],
    ["connection", "08006"],
    ["connection", "57P01"],
    ["connection", "57P02"],
    ["connection", "57P03"],
    ["connection", "57P05"],
    ["connection", "ECONNRESET"],
    ["connection", "ECONNREFUSED"],
    ["connection", "ETIMEDOUT"],
    ["connection", "EPIPE"],
    ["connection", "ENOTFOUND"],
    ["connection", "CONNECTION_CLOSED"],
    ["connection", "CONNECTION_DESTROYED"],
    ["connection", "CONNECTION_ENDED"],
    ["connection", "CONNECT_TIMEOUT"],
    ["connection", "ERR_POSTGRES_CONNECTION_CLOSED"],
    ["connection", "ERR_POSTGRES_CONNECTION_FAILED"],
    ["connection", "ERR_POSTGRES_CONNECTION_REFUSED"],
    ["connection", "ERR_POSTGRES_CONNECTION_TIMEOUT"],
    ["connection", "ERR_POSTGRES_IDLE_TIMEOUT"],
    ["connection", "ERR_POSTGRES_LIFETIME_TIMEOUT"],
    ["unknown", "42P01"],
    ["unknown", "0A000"],
  ],
  mysql: [
    ["unique", 1062],
    ["unique", 1586],
    ["foreignKey", 1451],
    ["foreignKey", 1452],
    ["foreignKey", 1216],
    ["foreignKey", 1217],
    ["notNull", 1048],
    ["notNull", 1364],
    ["check", 3819],
    ["check", 4025],
    ["deadlock", 1213],
    ["timeout", 1205],
    ["timeout", 3024],
    ["timeout", 1969],
    ["cancelled", 1317],
    ["connection", 2002],
    ["connection", 2003],
    ["connection", 2006],
    ["connection", 2013],
    ["connection", 1040],
    ["connection", 1053],
    ["connection", "PROTOCOL_CONNECTION_LOST"],
    ["connection", "ERR_MYSQL_CONNECTION_CLOSED"],
    ["connection", "ERR_MYSQL_CONNECTION_FAILED"],
    ["connection", "ERR_MYSQL_CONNECTION_REFUSED"],
    ["connection", "ERR_MYSQL_CONNECTION_TIMEOUT"],
    ["connection", "ERR_MYSQL_IDLE_TIMEOUT"],
    ["connection", "ERR_MYSQL_LIFETIME_TIMEOUT"],
    ["connection", "ECONNREFUSED"],
    ["unknown", 1146],
  ],
  sqlite: [
    ["unique", "SQLITE_CONSTRAINT_UNIQUE"],
    ["unique", "SQLITE_CONSTRAINT_PRIMARYKEY"],
    ["unique", "SQLITE_CONSTRAINT_ROWID"],
    ["foreignKey", "SQLITE_CONSTRAINT_FOREIGNKEY"],
    ["notNull", "SQLITE_CONSTRAINT_NOTNULL"],
    ["check", "SQLITE_CONSTRAINT_CHECK"],
    ["check", "SQLITE_CONSTRAINT_TRIGGER"],
    ["serialization", "SQLITE_BUSY_SNAPSHOT"],
    ["timeout", "SQLITE_BUSY"],
    ["timeout", "SQLITE_LOCKED"],
    ["cancelled", "SQLITE_INTERRUPT"],
    ["connection", "SQLITE_CANTOPEN"],
    ["connection", "SQLITE_NOTADB"],
    ["unknown", "SQLITE_ERROR"],
  ],
  mssql: [
    ["unique", 2627],
    ["unique", 2601],
    ["foreignKey", 547, "The INSERT statement conflicted with the FOREIGN KEY constraint."],
    ["foreignKey", 547, "The DELETE statement conflicted with the REFERENCE constraint."],
    ["check", 547, "The INSERT statement conflicted with the CHECK constraint."],
    ["notNull", 515],
    ["serialization", 3960],
    ["deadlock", 1205],
    ["timeout", 1222],
    ["timeout", "ETIMEOUT"],
    ["cancelled", "ECANCEL"],
    ["connection", "ESOCKET"],
    ["connection", "ECONNCLOSED"],
    ["connection", "ELOGIN"],
    ["unknown", 208],
  ],
}

const native = (dialect: SQLDialect, code: string | number, message = "failed"): Error => {
  if (typeof code === "string") return clientError(message, { code })
  return dialect === "mysql"
    ? clientError(message, { code: "ER_X", errno: code })
    : clientError(message, { code: "EREQUEST", number: code })
}

describe.each(Object.keys(codes) as SQLDialect[])("the code table of %s", (dialect) => {
  it.each(codes[dialect])("%s is %s %s", async (kind, code, message) => {
    const cause = native(dialect, code, message)
    const error = await dbErrorOf(dialect, cause)
    const [own, text] = texts[kind]
    expect(error).toMatchObject({
      name: "DbError",
      kind,
      code: own,
      nativeCode: code,
      dialect,
      message: `${text} (code ${code})`,
    })
    expect(error.cause).toBe(cause)
  })
})

describe("DbError", () => {
  it("is a SumakError with the statement and no values", async () => {
    const db = failingDb("pg", clientError("no", { code: "XX000" }))
    const error = await rejection(
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.email.eq("ada@example.com"))
        .many(),
    )
    expect(error).toBeInstanceOf(SumakError)
    expect(error).toMatchObject({ sql: 'SELECT "id" FROM "users" WHERE ("email" = $1)' })
    expect(error).not.toHaveProperty("params")
  })

  it("carries the values only with errors: { params: true }", async () => {
    const db = failingDb("pg", clientError("no"), { params: true })
    const error = await rejection(db.insertInto("users").values({ name: "Ada" }).exec())
    expect(error).toMatchObject({ params: ["Ada"] })
  })

  it("names the constraint, the table and the code in that order", async () => {
    const error = await dbErrorOf(
      "pg",
      clientError('duplicate key value violates unique constraint "users_email_key"', {
        code: "23505",
        detail: "Key (email)=(ada@example.com) already exists.",
        table: "users",
        constraint: "users_email_key",
      }),
    )
    expect(error.message).toBe(
      'unique constraint violated (constraint "users_email_key", table "users", code 23505)',
    )
    expect(error).toMatchObject({
      constraint: "users_email_key",
      table: "users",
      columns: ["email"],
    })
    expect(JSON.stringify({ ...error, cause: undefined, message: error.message })).not.toContain(
      "ada@example.com",
    )
  })

  it("leaves out what the client does not say", async () => {
    const error = await dbErrorOf("pg", new Error("no idea"))
    expect(error.message).toBe("database error")
    for (const key of ["nativeCode", "constraint", "table", "columns", "params"]) {
      expect(error).not.toHaveProperty(key)
    }
  })

  it.each(["a string", 7, null, undefined, Object.freeze({ code: "23505" })])(
    "wraps a client that throws %o",
    async (thrown) => {
      const error = await dbErrorOf("pg", thrown)
      expect(error.cause).toBe(thrown)
      expect(error.kind).toBe(typeof thrown === "object" && thrown ? "unique" : "unknown")
    },
  )

  it("leaves the client's error as it was", async () => {
    const cause = clientError("no", { code: "23505", detail: "x" })
    const before = { ...cause, message: cause.message, stack: cause.stack }
    const error = await dbErrorOf("pg", cause)
    expect(error.cause).toBe(cause)
    expect({ ...cause, message: cause.message, stack: cause.stack }).toEqual(before)
  })

  it("is not used with errors: { wrapDriverErrors: false }", async () => {
    const cause = clientError("no", { code: "23505" })
    const db = failingDb("pg", cause, { wrapDriverErrors: false })
    expect(await rejection(db.selectFrom("users").select("id").many())).toBe(cause)
    expect(await rejection(db.transaction(async () => {}))).toBe(cause)
  })
})

describe("Driver.errorInfo", () => {
  it("wins over what sumak reads itself", async () => {
    const error = await dbErrorOf("pg", clientError("no", { code: "23505", table: "a" }), () => ({
      nativeCode: "23503",
      constraint: "fk",
      table: "b",
      column: "c",
    }))
    expect(error).toMatchObject({
      kind: "foreignKey",
      nativeCode: "23503",
      constraint: "fk",
      table: "b",
      columns: ["c"],
    })
  })

  it("adds to it when it says less", async () => {
    const cause = clientError("no", { code: "23505", table: "a" })
    expect(await dbErrorOf("pg", cause, () => ({ constraint: "k" }))).toMatchObject({
      kind: "unique",
      constraint: "k",
      table: "a",
    })
    expect(await dbErrorOf("pg", cause, () => ({}))).toMatchObject({ kind: "unique" })
  })

  it("that throws changes nothing", async () => {
    const error = await dbErrorOf("pg", clientError("no", { code: "23505" }), () => {
      throw new Error("reader broke")
    })
    expect(error.kind).toBe("unique")
  })
})
