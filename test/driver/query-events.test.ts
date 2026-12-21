import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { QueryEvent, Row } from "../../src/driver/types.ts"
import { tx } from "../../src/ns/tx.ts"
import { multiTenant, softDelete } from "../../src/plugin/factories.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { recordingDriver } from "./recording-driver.ts"

const schema = defineSchema({
  schemas: ["audit"],
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull().unique(),
      tenant_id: integer(),
      deleted_at: timestamp(),
    },
    posts: { id: serial().primaryKey(), title: text().notNull(), user_id: integer() },
    "audit.logs": { id: serial().primaryKey(), note: text() },
  },
})

function watched<D extends Dialect = ReturnType<typeof pgDialect>>(
  config: {
    dialect?: D
    plugins?: ReturnType<typeof softDelete>[]
    fail?: RegExp
    rows?: Row[]
  } = {},
) {
  const events: QueryEvent[] = []
  const { rows } = config
  const driver = recordingDriver(
    "single",
    (sql) => config.fail?.test(sql) ?? false,
    config.dialect?.name,
  )
  if (rows !== undefined) {
    driver.stream = async function* () {
      yield* rows
    }
  }
  const db = sumak({
    dialect: (config.dialect ?? pgDialect()) as ReturnType<typeof pgDialect>,
    schema,
    driver,
    plugins: config.plugins ?? [],
    onQuery: (event) => events.push(event),
  })
  return { db, events, driver, last: () => events.at(-1)! }
}

const facts = (event: QueryEvent) => ({
  operation: event.operation,
  table: event.table,
  tables: event.tables,
})

describe("what an event says about its statement", () => {
  it("a SELECT with a join", async () => {
    const { db, events } = watched()
    await db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.user_id.eq(users.id))
      .select("name", "title")
      .many()
    expect(events.map((e) => e.phase)).toEqual(["start", "end"])
    for (const event of events) {
      expect(facts(event)).toEqual({
        operation: "SELECT",
        table: "users",
        tables: ["users", "posts"],
      })
      expect(event).toMatchObject({
        engine: "pg",
        depth: 0,
        attempt: 1,
        txId: undefined,
        label: undefined,
        crossTenantReason: undefined,
        sensitiveParams: [],
      })
    }
  })

  it("an INSERT behind a CTE is an INSERT, and the CTE is not a table", async () => {
    const { db, last } = watched()
    await db
      .insertInto("posts")
      .with("u", db.selectFrom("users").select("name"))
      .values({ title: "x" })
      .exec()
    expect(last().sql).toMatch(/^WITH /)
    expect(facts(last())).toEqual({
      operation: "INSERT",
      table: "posts",
      tables: ["posts", "users"],
    })
  })

  it("a CTE named like a table hides it only where it is in scope", async () => {
    const { db, last } = watched()
    await db
      .with("posts", db.selectFrom("posts").select("id"))
      .selectFrom("posts")
      .select("id")
      .many()
    expect(facts(last())).toEqual({ operation: "SELECT", table: undefined, tables: ["posts"] })
  })

  it("a set operation is a SELECT over all its tables", async () => {
    const { db, last } = watched()
    await db.selectFrom("users").select("id").union(db.selectFrom("posts").select("id")).many()
    expect(facts(last())).toEqual({
      operation: "SELECT",
      table: "users",
      tables: ["users", "posts"],
    })
  })

  it("a subquery in WHERE and a schema-qualified table", async () => {
    const { db, last } = watched()
    await db
      .deleteFrom("audit.logs")
      .where(({ logs }) => logs.id.in(db.selectFrom("posts").select("id")))
      .exec()
    expect(facts(last())).toEqual({
      operation: "DELETE",
      table: "audit.logs",
      tables: ["audit.logs", "posts"],
    })
  })

  it("a subquery in FROM has no primary table", async () => {
    const { db, last } = watched()
    await db.selectFrom(db.selectFrom("users").select("id").as("u")).select("id").many()
    expect(facts(last())).toEqual({ operation: "SELECT", table: undefined, tables: ["users"] })
  })

  it("withSchema() shows in the names", async () => {
    const { db, last } = watched()
    await db.withSchema("app").selectFrom("users").select("id").many()
    expect(facts(last())).toEqual({
      operation: "SELECT",
      table: "app.users",
      tables: ["app.users"],
    })
  })

  it("UPDATE ... FROM", async () => {
    const { db, last } = watched()
    await db
      .update("posts")
      .set({ title: "x" })
      .from("users")
      .where(({ posts, users }) => posts.user_id.eq(users.id))
      .exec()
    expect(facts(last())).toEqual({
      operation: "UPDATE",
      table: "posts",
      tables: ["posts", "users"],
    })
  })

  it("MERGE", async () => {
    const { db, last } = watched()
    await db
      .mergeInto("users")
      .using("posts", ({ users, posts }) => posts.user_id.eq(users.id))
      .whenMatched()
      .update({ name: "x" })
      .exec()
    expect(facts(last())).toEqual({
      operation: "MERGE",
      table: "users",
      tables: ["users", "posts"],
    })
  })

  it.each([
    ["pg", pgDialect()],
    ["mysql", mysqlDialect()],
  ] as [string, Dialect][])("an upsert on %s is an INSERT", async (_name, dialect) => {
    const { db, last } = watched({ dialect })
    await db
      .insertInto("users")
      .values({ name: "a" })
      .onConflict(["name"])
      .doUpdate({ name: "b" })
      .exec()
    expect(facts(last())).toEqual({ operation: "INSERT", table: "users", tables: ["users"] })
  })

  it("softDelete() and restore() are UPDATEs", async () => {
    const { db, last } = watched({ plugins: [softDelete({ tables: ["users"] })] })
    await db
      .softDelete("users")
      .where(({ users }) => users.id.eq(1))
      .exec()
    expect(last().operation).toBe("UPDATE")
    await db
      .restore("users")
      .where(({ users }) => users.id.eq(1))
      .exec()
    expect(last().operation).toBe("UPDATE")
  })

  it("EXPLAIN keeps the tables of the statement it explains", async () => {
    const { db, last } = watched()
    await db.selectFrom("users").select("id").explain().many()
    expect(facts(last())).toEqual({ operation: "EXPLAIN", table: "users", tables: ["users"] })
  })

  it("a raw statement and a hand-built query have no operation and no table", async () => {
    const { db, last } = watched()
    await db.raw`SELECT * FROM users`.many()
    expect(facts(last())).toEqual({ operation: undefined, table: undefined, tables: [] })
    await db.executeCompiled({ sql: "SELECT 1", params: [] })
    expect(facts(last())).toEqual({ operation: undefined, table: undefined, tables: [] })
  })

  it("compiled and prepared queries say it on every call", async () => {
    const { db, events } = watched()
    const query = db.selectFrom("users").select("id").toCompiled<{}>()
    await query.many({})
    await query.first({})
    await db.prepared(query).many({})
    expect(events).toHaveLength(6)
    for (const event of events) expect(event.operation).toBe("SELECT")
  })

  it("db.compile(tx.*) run by hand says what it is", async () => {
    const { db, last } = watched()
    await db.executeCompiledNoRows(db.compile(tx.begin()))
    expect(last().operation).toBe("BEGIN")
  })

  it("a stream", async () => {
    const { db, events } = watched({ rows: [{ id: 1 }] })
    for await (const _ of db.selectFrom("users").select("id").stream()) void _
    expect(events.map((e) => [e.phase, e.operation, e.table])).toEqual([
      ["start", "SELECT", "users"],
      ["end", "SELECT", "users"],
    ])
  })

  it("the reason given to crossTenant()", async () => {
    const { db, last } = watched({
      plugins: [multiTenant({ tables: ["users"], column: "tenant_id", tenantId: 1, strict: true })],
    })
    await db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.user_id.eq(users.id))
      .select("title")
      .crossTenant({ reason: "posts are shared" })
      .many()
    expect(last().crossTenantReason).toBe("posts are shared")
  })

  it.each([
    ["pg", pgDialect()],
    ["mysql", mysqlDialect()],
    ["mariadb", mysqlDialect({ flavor: "mariadb" })],
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ] as [string, Dialect][])("engine %s", async (engine, dialect) => {
    const { db, last } = watched({ dialect })
    await db.selectFrom("users").select("id").many()
    expect(last().engine).toBe(engine)
  })

  it("the compiled query still equals { sql, params }", () => {
    const { db } = watched()
    const query = db.selectFrom("users").select("id").toSQL()
    expect(query).toEqual({ sql: 'SELECT "id" FROM "users"', params: [] })
    expect(Object.keys(query)).toEqual(["sql", "params"])
    expect(JSON.stringify(query)).toBe('{"sql":"SELECT \\"id\\" FROM \\"users\\"","params":[]}')
  })

  it("a query:after hook that rewrites the text keeps what the AST says", async () => {
    const { db, last } = watched()
    db.hook("query:after", (ctx) => ({ sql: `${ctx.query.sql} -- x`, params: ctx.query.params }))
    await db.selectFrom("users").select("id").many()
    expect(last().sql).toBe('SELECT "id" FROM "users" -- x')
    expect(last().operation).toBe("SELECT")
  })
})

describe("the transaction of an event", () => {
  it("statements carry the id of the BEGIN event, and savepoints a deeper depth", async () => {
    const { db, events } = watched()
    await db.selectFrom("users").select("id").many()
    await db.transaction(async (trx) => {
      await trx.selectFrom("users").select("id").many()
      await trx.transaction(async (inner) => {
        await inner.selectFrom("posts").select("id").many()
      })
      await trx
        .transaction(async () => {
          throw new Error("undo")
        })
        .catch(() => {})
    })
    const begin = events.find((e) => e.txPhase === "begin")!
    const seen = events
      .filter((e) => e.phase !== "start" || e.kind === "transaction")
      .map((e) => [e.operation, e.depth, e.txId])
    expect(seen).toEqual([
      ["SELECT", 0, undefined],
      ["BEGIN", 1, begin.id],
      ["SELECT", 1, begin.id],
      ["SAVEPOINT", 1, begin.id],
      ["SELECT", 2, begin.id],
      ["RELEASE", 1, begin.id],
      ["SAVEPOINT", 1, begin.id],
      ["ROLLBACK", 1, begin.id],
      ["COMMIT", 1, begin.id],
    ])
    expect(events.every((e) => e.attempt === 1)).toBe(true)
  })

  it("two transactions have two ids, and a rollback keeps its own", async () => {
    const { db, events } = watched()
    await db.transaction((trx) => trx.selectFrom("users").select("id").many())
    await expect(
      db.transaction(async (trx) => {
        await trx.selectFrom("users").select("id").many()
        throw new Error("undo")
      }),
    ).rejects.toThrow("undo")
    const [one, two] = events.filter((e) => e.txPhase === "begin").map((e) => e.id)
    expect(one).not.toBe(two)
    expect(events.map((e) => e.txId)).toEqual([one, one, one, one, two, two, two, two])
    expect(events.at(-1)).toMatchObject({ operation: "ROLLBACK", phase: "error", id: two })
  })

  it("connection() without a transaction adds nothing", async () => {
    const { db, events } = watched()
    await db.connection(async (conn) => {
      await conn.selectFrom("users").select("id").many()
      await conn.transaction((trx) => trx.selectFrom("users").select("id").many())
    })
    expect(events.map((e) => [e.phase, e.operation, e.depth, e.txId === undefined])).toEqual([
      ["start", "SELECT", 0, true],
      ["end", "SELECT", 0, true],
      ["start", "BEGIN", 1, false],
      ["start", "SELECT", 1, false],
      ["end", "SELECT", 1, false],
      ["end", "COMMIT", 1, false],
    ])
  })

  it("a label on the transaction names only its own events", async () => {
    const { db, events, driver } = watched()
    await db.transaction((trx) => trx.selectFrom("users").select("id").many(), { label: "job" })
    expect(events.map((e) => [e.operation, e.label])).toEqual([
      ["BEGIN", "job"],
      ["SELECT", undefined],
      ["SELECT", undefined],
      ["COMMIT", "job"],
    ])
    expect(driver.sql).toEqual(["BEGIN", 'SELECT "id" FROM "users"', "COMMIT"])
  })

  it("refuses a label a comment could not hold", async () => {
    const { db, driver } = watched()
    await expect(db.transaction(async () => {}, { label: "a*/b" })).rejects.toThrow(
      "a label is 1 to 128 characters",
    )
    expect(driver.sql).toEqual([])
  })
})
