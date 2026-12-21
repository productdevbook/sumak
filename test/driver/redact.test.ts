import Database from "better-sqlite3"
import { describe, expect, it, vi } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { formatParams, nativeCodeOf, safeError, safeErrorText } from "../../src/driver/redact.ts"
import type { ParamFormat } from "../../src/driver/redact.ts"
import type { QueryEvent } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { DbError, InvalidArgumentError, ValidationError } from "../../src/errors.ts"
import type { DebugLogEntry } from "../../src/plugin/debug-logger.ts"
import { debugLogger, multiTenant } from "../../src/plugin/factories.ts"
import { bigint, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { recordingDriver } from "./recording-driver.ts"

const print = (value: unknown, format: ParamFormat) => formatParams([value], [], format)[0]

describe("how a value prints", () => {
  const cases: [string, unknown, string, string][] = [
    ["null", null, "<null>", "null"],
    ["boolean", true, "<boolean>", "true"],
    ["number", 42, "<number>", "42"],
    ["bigint", 42n, "<bigint>", "42n"],
    ["string", 'a"b', "<string>", '"a\\"b"'],
    ["Date", new Date(0), "<date>", "1970-01-01T00:00:00.000Z"],
    ["invalid Date", new Date(Number.NaN), "<date>", "<date>"],
    ["Uint8Array", new Uint8Array(16), "<bytes>", "<bytes 16>"],
    ["array", [1n, "x", null], "<array>", '[42n, "x", null]'.replace("42n", "1n")],
    ["undefined", undefined, "<undefined>", "undefined"],
    ["object", { a: 1 }, "<object>", '{"a":1}'],
  ]
  it.each(cases)("%s", (_name, value, redacted, shown) => {
    expect(print(value, "redact")).toBe(redacted)
    expect(print(value, "show")).toBe(shown)
  })

  it("cuts a long string and a long array at 200 characters", () => {
    expect(print("x".repeat(1000), "show")).toHaveLength(201)
    expect(
      print(
        Array.from({ length: 1000 }, () => 1n),
        "show",
      ),
    ).toHaveLength(201)
  })

  it("calls a function with the value and its position from 0, and prints what it returns", () => {
    const seen: unknown[] = []
    const format: ParamFormat = (value, index) => {
      seen.push([value, index])
      return index === 0 ? "first" : 2n
    }
    expect(formatParams(["a", "b"], [], format)).toEqual(['"first"', "2n"])
    expect(seen).toEqual([
      ["a", 0],
      ["b", 1],
    ])
  })

  it("never throws, and never calls the function for a sensitive value", () => {
    const loop: { self?: unknown } = {}
    loop.self = loop
    expect(print(loop, "show")).toBe("<redacted>")
    expect(
      print("a", () => {
        throw new Error("no")
      }),
    ).toBe("<redacted>")
    const format = vi.fn()
    for (const setting of ["redact", "show", format] as ParamFormat[]) {
      expect(formatParams(["s3cret"], [0], setting)).toEqual(["<redacted>"])
    }
    expect(format).not.toHaveBeenCalled()
  })
})

describe("the safe form of an error", () => {
  it("keeps the code and message of a sumak error", () => {
    expect(safeError(new InvalidArgumentError("bad limit"))).toEqual({
      name: "InvalidArgumentError",
      code: "SUMAK_ARG_INVALID",
      message: "bad limit",
    })
  })

  it("keeps only the code of a ValidationError, whose message the application wrote", () => {
    const error = new ValidationError({
      table: "users",
      column: "email",
      value: "ada@example.com",
      message: "ada@example.com is taken",
    })
    expect(safeErrorText(safeError(error))).toBe(error.code)
  })

  it("keeps only the name of any other error, its message with show", () => {
    const error = new Error("Key (name)=(ada) already exists", { cause: new Error("ada") })
    expect(safeError(error)).toEqual({ name: "Error" })
    expect(safeError(error, true)).toEqual({ name: "Error", message: error.message })
    expect(safeError("ada")).toEqual({ name: "Error" })
  })

  it("reads the native code of each driver", () => {
    expect(nativeCodeOf("pg", { code: "23505" })).toBe("23505")
    expect(nativeCodeOf("mysql", { code: "ER_DUP_ENTRY", errno: 1062 })).toBe("1062")
    expect(nativeCodeOf("mariadb", { code: "ER_DUP_ENTRY", errno: 1062 })).toBe("1062")
    expect(nativeCodeOf("mssql", { code: "EREQUEST", number: 2627 })).toBe("2627")
    expect(nativeCodeOf("mssql", { code: "ETIMEOUT" })).toBe("ETIMEOUT")
    expect(nativeCodeOf("sqlite", { code: "SQLITE_CONSTRAINT_UNIQUE" })).toBe(
      "SQLITE_CONSTRAINT_UNIQUE",
    )
    expect(nativeCodeOf("pg", { code: "a value with spaces" })).toBeUndefined()
    expect(nativeCodeOf("pg", new InvalidArgumentError("x"))).toBeUndefined()
    expect(nativeCodeOf("pg", null)).toBeUndefined()
    const dbError = { dialect: "mysql", sql: "x", cause: new Error("x") } as const
    expect(
      nativeCodeOf("mysql", new DbError({ ...dbError, kind: "unique", nativeCode: 1062 })),
    ).toBe("1062")
    expect(nativeCodeOf("mysql", new DbError({ ...dbError, kind: "unknown" }))).toBeUndefined()
  })
})

const tables = {
  users: {
    id: serial().primaryKey(),
    name: text().notNull().unique(),
    email: text().sensitive(),
    age: integer(),
    score: bigint(),
    tenant_id: integer(),
  },
}
const schema = defineSchema({ tables })
const plainSchema = defineSchema({
  tables: { users: { ...tables.users, email: text() } },
})

function setup(config: { dialect?: Dialect; schema?: typeof schema; params?: ParamFormat } = {}) {
  const entries: DebugLogEntry[] = []
  const events: QueryEvent[] = []
  const db = sumak({
    dialect: (config.dialect ?? pgDialect()) as ReturnType<typeof pgDialect>,
    schema: config.schema ?? schema,
    driver: recordingDriver("single", undefined, config.dialect?.name),
    onQuery: (event) => events.push(event),
    plugins: [
      debugLogger({
        sink: (entry) => entries.push(entry),
        ...(config.params === undefined ? {} : { params: config.params }),
      }),
    ],
  })
  return { db, entries, events, params: () => entries.at(-1)!.params }
}

describe("a sensitive column", () => {
  it("is hidden under every setting, in an INSERT and a WHERE", async () => {
    const custom: ParamFormat = (value) => value
    for (const [params, name] of [
      ["redact", "<string>"],
      ["show", '"ada"'],
      [custom, '"ada"'],
    ] as [ParamFormat, string][]) {
      const { db, entries } = setup({ params })
      await db.insertInto("users").values({ name: "ada", email: "ada@example.com" }).exec()
      await db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.name.eq("ada").and(users.email.eq("ada@example.com")))
        .many()
      expect(entries).toHaveLength(6)
      for (const entry of entries) expect(entry.params).toEqual([name, "<redacted>"])
    }
  })

  it("onQuery keeps the raw values and lists the positions", async () => {
    const { db, events } = setup()
    await db.insertInto("users").values({ name: "ada", email: "ada@example.com" }).exec()
    for (const event of events) {
      expect(event.params).toEqual(["ada", "ada@example.com"])
      expect(event.sensitiveParams).toEqual([1])
    }
  })

  it.each([
    ["pg", pgDialect()],
    ["mysql", mysqlDialect()],
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ] as [string, Dialect][])("writes and comparisons on %s", async (_name, dialect) => {
    const { db, events } = setup({ dialect })
    const sensitive = () => events.at(-1)!.sensitiveParams
    await db
      .update("users")
      .set({ name: "n", email: "e" })
      .where(({ users }) => users.age.between(1, 2))
      .exec()
    expect(sensitive()).toEqual([1])

    const where = async (
      predicate: Parameters<ReturnType<typeof db.selectFrom<"users">>["where"]>[0],
    ) => {
      await db.selectFrom("users").select("id").where(predicate).many()
      return sensitive()
    }
    expect(await where(({ users }) => users.age.in([1, 2, 3]))).toEqual([])
    expect(await where(({ users }) => users.email.in(["a", "b"]))).toEqual([0, 1])
    expect(await where(({ users }) => users.name.like("a%"))).toEqual([])
    expect(await where(({ users }) => users.email.like("a%"))).toEqual([0])
    expect(await where(({ users }) => users.email.between("a", "b"))).toEqual([0, 1])
    expect(await where(({ users }) => users.name.neq("a"))).toEqual([])
  })

  it("an upsert and a MERGE", async () => {
    const { db, events } = setup()
    await db
      .insertInto("users")
      .values({ name: "n", email: "e" })
      .onConflict(["name"])
      .doUpdate({ email: "e2", age: 3 })
      .exec()
    expect(events.at(-1)).toMatchObject({
      params: ["n", "e", "e2", 3],
      sensitiveParams: [1, 2],
    })
    await db
      .mergeInto("users")
      .using("users", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "n", email: "e" })
      .whenNotMatched()
      .insert({ name: "n2", email: "e2" })
      .exec()
    expect(events.at(-1)).toMatchObject({
      params: ["n", "e", "n2", "e2"],
      sensitiveParams: [1, 3],
    })
  })

  it("hides every value that is not tied to a column that is not sensitive", async () => {
    const { db, events, params } = setup({ params: "show" })
    await db.raw`SELECT * FROM users WHERE email = ${"ada@example.com"}`.many()
    expect(params()).toEqual(["<redacted>"])
    await db.executeCompiled({ sql: "SELECT $1", params: ["x"] })
    expect(params()).toEqual(["<redacted>"])
    await db.executeCompiled({ ...db.insertInto("users").values({ name: "n" }).toSQL() })
    expect(params()).toEqual(["<redacted>"])
    expect(events.at(-1)!.sensitiveParams).toEqual([0])
  })

  it("a query:after hook that changes the parameters hides them all", async () => {
    const { db, params } = setup({ params: "show" })
    db.hook("query:after", (ctx) => ({
      sql: ctx.query.sql,
      params: ["moved", ...ctx.query.params.slice(1)],
    }))
    await db.insertInto("users").values({ name: "n" }).exec()
    expect(params()).toEqual(["<redacted>"])
  })

  it("without a sensitive column in the schema nothing is", async () => {
    const { db, events, params } = setup({ schema: plainSchema as never, params: "show" })
    await db.raw`SELECT ${"x"}`.many()
    expect(params()).toEqual(['"x"'])
    expect(events.at(-1)!.sensitiveParams).toEqual([])
  })

  it("a compiled query keeps the marks for the values it is given", async () => {
    const { db, entries, events } = setup({ params: "show" })
    const query = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) =>
        users.name
          .eq(placeholder("name") as never)
          .and(users.email.eq(placeholder("email") as never)),
      )
      .toCompiled<{ name: string; email: string }>()
    expect(entries.at(-1)!.params).toEqual(["<placeholder>", "<placeholder>"])
    await query.many({ name: "ada", email: "ada@example.com" })
    expect(entries.at(-1)!.params).toEqual(['"ada"', "<redacted>"])
    expect(events.at(-1)!.sensitiveParams).toEqual([1])
  })

  it("shows a limit, and an array of an unnest insert when its column is not sensitive", async () => {
    const { db, events } = setup()
    await db.selectFrom("users").select("id").whereEq({ name: "n" }).limit(5).many()
    expect(events.at(-1)).toMatchObject({ params: ["n", 5], sensitiveParams: [] })
    const rows = [
      { name: "a", email: "x" },
      { name: "b", email: "y" },
    ]
    await db.insertInto("users").values(rows, { strategy: "unnest" }).exec()
    expect(events.at(-1)).toMatchObject({
      params: [
        ["a", "b"],
        ["x", "y"],
      ],
      sensitiveParams: [1],
    })
  })

  it("the predicate a plugin adds is marked like any other", async () => {
    const events: QueryEvent[] = []
    const db = sumak({
      dialect: pgDialect(),
      schema,
      driver: recordingDriver("single"),
      onQuery: (event) => events.push(event),
      plugins: [multiTenant({ tables: ["users"], column: "tenant_id", tenantId: 7 })],
    })
    await db.selectFrom("users").select("id").many()
    expect(events[0]).toMatchObject({ params: [7], sensitiveParams: [] })
  })

  it("does not change the SQL or the parameters", () => {
    const marked = setup().db.insertInto("users").values({ name: "a", email: "b" }).toSQL()
    const plain = setup({ schema: plainSchema as never })
      .db.insertInto("users")
      .values({ name: "a", email: "b" })
      .toSQL()
    expect(marked).toEqual(plain)
  })
})

describe("a duplicate key on SQLite", () => {
  it("log and debugLogger print neither the value nor the message", async () => {
    const raw = new Database(":memory:")
    raw.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT UNIQUE)")
    raw.exec(
      "CREATE TRIGGER t BEFORE INSERT ON users WHEN NEW.name = 'dup-secret' BEGIN SELECT RAISE(ABORT, 'dup-secret taken'); END",
    )
    const lines: unknown[] = []
    const spies = (["log", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args)),
    )
    try {
      const db = sumak({
        dialect: sqliteDialect(),
        schema: plainSchema,
        driver: betterSqlite3Driver(raw),
        log: true,
        plugins: [debugLogger({ color: false })],
      })
      await expect(
        db.insertInto("users").values({ name: "dup-secret" }).exec(),
      ).rejects.toMatchObject({
        name: "DbError",
        kind: "check",
        cause: { message: "dup-secret taken" },
      })
    } finally {
      for (const spy of spies) spy.mockRestore()
      raw.close()
    }
    expect(lines.length).toBeGreaterThan(2)
    expect(JSON.stringify(lines)).not.toContain("dup-secret")
  })
})
