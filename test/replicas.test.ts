import Database from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { placeholder } from "../src/builder/compiled.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { sqliteDialect } from "../src/dialect/sqlite.ts"
import type { Driver, OnQueryListener, QueryEvent } from "../src/driver/types.ts"
import { betterSqlite3Driver } from "../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../src/drivers/better-sqlite3.ts"
import {
  ConnectionClosedError,
  InvalidArgumentError,
  InvalidConfigError,
  InvalidQueryError,
  ParameterLimitError,
  RowScopeError,
  UnsupportedDriverFeatureError,
} from "../src/errors.ts"
import { createOtelListener } from "../src/otel.ts"
import { multiTenant } from "../src/plugin/factories.ts"
import type { SumakPlugin } from "../src/plugin/types.ts"
import { withReplicas } from "../src/replicas.ts"
import { boolean, integer, serial, text } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { sumak } from "../src/sumak.ts"
import { recordingDriver } from "./driver/recording-driver.ts"
import { mockDriver } from "./helpers/driver.ts"
import { rejection } from "./helpers/errors.ts"
import { deleteNode } from "./helpers/nodes.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      active: boolean().notNull().defaultTo(true),
      tenantId: integer().notNull().defaultTo(1),
    },
  },
})

const opened: Database.Database[] = []
afterEach(() => {
  for (const file of opened.splice(0)) file.close()
})

/** A database whose only user is named after the server it stands for. */
function server(name: string) {
  const file = new Database(":memory:")
  opened.push(file)
  file.exec(
    'CREATE TABLE users ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL, "active" INTEGER NOT NULL DEFAULT 1, "tenantId" INTEGER NOT NULL DEFAULT 1)',
  )
  file.prepare("INSERT INTO users (name) VALUES (?)").run(name)
  file.prepare("INSERT INTO users (name, tenantId) VALUES (?, 2)").run(`${name} of tenant 2`)
  const driver = betterSqlite3Driver(file as unknown as BetterSqlite3Database)
  return { file, driver, names: () => file.prepare("SELECT name FROM users").pluck().all() }
}

function setup(options: { plugins?: SumakPlugin[]; onQuery?: OnQueryListener } = {}) {
  const [primary, first, second] = [server("primary"), server("first"), server("second")]
  const db = withReplicas(
    sumak({ dialect: sqliteDialect(), schema, driver: primary.driver, ...options }),
    [first.driver, second.driver],
  )
  return { db, primary, first, second }
}

type Db = ReturnType<typeof setup>["db"]
type Reads = Pick<Db["replica"], "selectFrom">
const one = (from: Reads) =>
  from
    .selectFrom("users")
    .select("name")
    .where(({ users }) => users.id.eq(1))
    .one()
    .then(({ name }) => name)

describe("withReplicas() on SQLite", () => {
  it("reads from the replicas in turn and from the primary otherwise", async () => {
    const { db } = setup()
    const seen = []
    for (let i = 0; i < 3; i++) seen.push(await one(db.replica))
    expect(seen).toEqual(["first", "second", "first"])
    expect(await one(db)).toBe("primary")
  })

  it("a replica kept in a constant stays the same one", async () => {
    const { replica } = setup().db
    expect([await one(replica), await one(replica)]).toEqual(["first", "first"])
    expect(replica.target).toBe("replica:0")
  })

  it("writes and transactions run on the primary", async () => {
    const { db, primary, first, second } = setup()
    await db.insertInto("users").values({ name: "written" }).exec()
    const inside = await db.transaction(async (trx) => {
      await trx.insertInto("users").values({ name: "in a transaction" }).exec()
      return trx.selectFrom("users").select("name").many()
    })
    expect(inside.map(({ name }) => name)).toEqual([
      "primary",
      "primary of tenant 2",
      "written",
      "in a transaction",
    ])
    await db.connection(async (conn) => expect(await one(conn)).toBe("primary"))
    expect(primary.names()).toHaveLength(4)
    expect([...first.names(), ...second.names()]).toEqual([
      "first",
      "first of tenant 2",
      "second",
      "second of tenant 2",
    ])
  })

  it("instances made of it have the same replicas and share the turn", async () => {
    const { db } = setup()
    expect(await one(db.withContext({}).replica)).toBe("first")
    expect(await one(db.use().replica)).toBe("second")
    expect(await one(db.replica)).toBe("first")
  })

  it("every way of reading works", async () => {
    const { db } = setup()
    const { replica } = db
    const names = replica.selectFrom("users").select("name").orderBy("id")
    const expected = [{ name: "first" }, { name: "first of tenant 2" }]
    expect(await names.many()).toEqual(expected)
    expect(await names.first()).toEqual(expected[0])
    expect(await names.count()).toBe(2)
    const streamed = []
    for await (const row of names.stream()) streamed.push(row)
    expect(streamed).toEqual(expected)
    expect(
      await replica
        .with("u", replica.selectFrom("users").select("name"))
        .selectFrom("u")
        .select("name")
        .many(),
    ).toEqual(expected)
    const byId = replica
      .selectFrom("users")
      .select("name")
      .where(({ users }) => users.id.eq(placeholder("id")))
      .toCompiled<{ id: number }>()
    expect(await byId.one({ id: 2 })).toEqual(expected[1])
  })

  it("prepared() binds a compiled SELECT to the replica", async () => {
    const { db } = setup()
    const compiled = db.selectFrom("users").select("name").orderBy("id").toCompiled<{}>()
    expect(await compiled.first({})).toEqual({ name: "primary" })
    expect(await db.replica.prepared(compiled).first({})).toEqual({ name: "first" })
  })

  it("filters rows by the plugins of the instance", async () => {
    const { db } = setup({
      plugins: [
        multiTenant({
          tables: ["users"],
          column: "tenantId",
          tenantId: (ctx) => ctx?.tenantId,
        }),
      ],
    })
    const names = (from: Db) => from.replica.selectFrom("users").select("name").many()
    expect(await names(db.withContext({ tenantId: 2 }))).toEqual([{ name: "first of tenant 2" }])
    expect(await names(db.withContext({ tenantId: 1 }))).toEqual([{ name: "second" }])
    await expect(names(db)).rejects.toBeInstanceOf(RowScopeError)
  })
})

describe("a replica does not write", () => {
  const recorded = () => {
    const primary = recordingDriver("single")
    const replica = recordingDriver("single")
    const db = withReplicas(sumak({ dialect: pgDialect(), schema, driver: primary }), [replica])
    return { db, primary, replica }
  }

  it.each([
    "insertInto",
    "insertMany",
    "copyInto",
    "update",
    "deleteFrom",
    "mergeInto",
    "softDelete",
    "restore",
    "batch",
    "raw",
    "transaction",
    "startTransaction",
    "connection",
    "close",
    "executeCompiled",
    "executeCompiledNoRows",
    "listen",
  ])("%s() throws at run time and names the instance to call", (name) => {
    const { db, replica } = recorded()
    const untyped = db.replica as unknown as Record<string, (...args: unknown[]) => unknown>
    expect(() => untyped[name]!("users")).toThrow(InvalidQueryError)
    expect(() => untyped[name]!("users")).toThrow(`replica:0 only reads; call ${name}() on db`)
    expect(replica.sql).toEqual([])
  })

  it("prepared() refuses a compiled write", () => {
    const { db, replica } = recorded()
    const write = db
      .update("users")
      .set({ name: "x" })
      .where(({ users }) => users.id.eq(1))
      .toCompiled<{}>()
    expect(() => db.replica.prepared(write)).toThrow("replica:0 only reads; run this UPDATE on db")
    const plan = db.deleteFrom("users").allRows().explain({ analyze: true }).toCompiled<{}>()
    expect(() => db.replica.prepared(plan)).toThrow("replica:0 only reads; run this DELETE on db")
    expect(replica.sql).toEqual([])
  })

  it("the run() of a compiled query, which returns no rows, is refused", async () => {
    const { db, replica } = recorded()
    const compiled = db.replica.selectFrom("users").select("id").toCompiled<{}>()
    const error = await rejection(compiled.run({}))
    expect(String(error)).toContain("replica:0 only reads")
    expect(replica.sql).toEqual([])
  })

  it("refuses what a hook or a plugin made of a SELECT", async () => {
    const locking: SumakPlugin = {
      name: "locking",
      transformNode: (node) =>
        node.type === "select" ? { ...node, lock: { mode: "UPDATE" } } : node,
    }
    const writing: SumakPlugin = {
      name: "writing",
      transformTree: (node) =>
        node.type === "select" ? { ...deleteNode("users"), allRows: true } : node,
    }
    const { db, replica } = recorded()
    const hooked = recorded()
    hooked.db.hook("select:before", ({ node }) => ({ ...node, lock: { mode: "UPDATE" } }))
    const compiled = db.selectFrom("users").select("id").toCompiled<{}>()
    for (const from of [db.use(locking).replica, hooked.db.replica]) {
      const query = from.selectFrom("users").select("id")
      expect(await rejection(query.many())).toMatchObject({
        message: "replica:0 only reads; a row lock belongs in a transaction on db",
      })
      expect(() => query.toCompiled<{}>()).toThrow("replica:0 only reads")
      expect(() => from.prepared(compiled)).toThrow("replica:0 only reads")
    }
    const written = db.use(writing).replica.selectFrom("users").select("id")
    expect(await rejection(written.many())).toMatchObject({
      message: "replica:0 only reads; run this DELETE on db",
    })
    expect([...replica.sql, ...hooked.replica.sql]).toEqual([])
  })

  it("refuses a row lock at every depth", async () => {
    const { db, replica } = recorded()
    const locked = db.selectFrom("users").select("id").lock({ mode: "update" })
    const queries = [
      db.replica.selectFrom("users").select("id").lock({ mode: "share" }),
      db.replica.selectFrom(locked.as("u")).select("id"),
      db.replica.with("u", locked).selectFrom("u").select("id"),
      db.replica
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.id.in(locked)),
    ]
    for (const query of queries) {
      const error = await rejection(query.many())
      expect(error).toBeInstanceOf(InvalidQueryError)
      expect(error).toMatchObject({
        message: "replica:0 only reads; a row lock belongs in a transaction on db",
      })
    }
    expect(replica.sql).toEqual([])
  })
})

describe("what withReplicas() takes", () => {
  const primary = () => sumak({ dialect: pgDialect(), schema, driver: recordingDriver("single") })
  const refused = (make: () => unknown): unknown => {
    try {
      make()
    } catch (error) {
      return error
    }
    throw new Error("nothing was thrown")
  }

  it("needs a replica, and a driver for the primary", () => {
    const none = refused(() => withReplicas(primary(), []))
    expect(none).toBeInstanceOf(InvalidConfigError)
    expect(none).toMatchObject({ option: "replicas" })
    const without = sumak({ dialect: pgDialect(), schema })
    const missing = refused(() => withReplicas(without, [recordingDriver()]))
    expect(missing).toBeInstanceOf(InvalidConfigError)
    expect(missing).toMatchObject({ option: "driver" })
  })

  it("checks each replica against the dialect and says which one is wrong", () => {
    const error = refused(() =>
      withReplicas(primary(), [recordingDriver(), recordingDriver("single", undefined, "mysql")]),
    )
    expect(error).toBeInstanceOf(InvalidConfigError)
    expect(error).toMatchObject({
      message: "replicas[1]: this driver is for mysql but the dialect is pg",
      option: "replicas[1].capabilities",
    })
  })

  it("refuses an instance that has replicas, and the one of a transaction", async () => {
    const db = withReplicas(primary(), [recordingDriver()])
    expect(refused(() => withReplicas(db, [recordingDriver()]))).toBeInstanceOf(
      InvalidArgumentError,
    )
    await db.transaction(async (trx) => {
      expect(refused(() => withReplicas(trx, [recordingDriver()]))).toBeInstanceOf(
        InvalidArgumentError,
      )
    })
  })

  it("takes the primary's driver where there is no replica, and closes it once", async () => {
    let closes = 0
    const driver: Driver = Object.assign(recordingDriver("single"), {
      close: async () => void closes++,
    })
    const db = withReplicas(sumak({ dialect: pgDialect(), schema, driver }), [driver])
    await db.replica.selectFrom("users").select("id").many()
    await db.close()
    expect(closes).toBe(1)
  })

  it("each replica has its own capabilities, and an error names it", async () => {
    const small = mockDriver("pg", { ...recordingDriver("single"), name: "small" } as Driver, {
      maxParameters: 2,
      cancel: "none",
    })
    const db = withReplicas(primary(), [small])
    const byIds = (from: Pick<typeof db.replica, "selectFrom">) =>
      from
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.id.in([1, 2, 3]))
    expect(() => byIds(db).toSQL()).not.toThrow()
    expect(() => byIds(db.replica).toSQL()).toThrow(ParameterLimitError)

    const users = db.replica.selectFrom("users").select("id")
    const timeout = await rejection(users.many({ timeoutMs: 10 }))
    expect(timeout).toBeInstanceOf(UnsupportedDriverFeatureError)
    expect(timeout).toMatchObject({
      driver: "small (replica:0)",
      message: "statement timeouts are not supported by small (replica:0)",
    })
    const stream = users.stream()[Symbol.asyncIterator]()
    expect(await rejection(stream.next())).toMatchObject({
      feature: "stream",
      message: "streaming is not supported by small (replica:0)",
    })

    const limited = sumak({
      dialect: pgDialect(),
      schema,
      driver: recordingDriver("single"),
      defaults: { timeoutMs: 100 },
    })
    expect(refused(() => withReplicas(limited, [small]))).toMatchObject({
      message: "statement timeouts are not supported by small (replica:0)",
    })
  })
})

describe("events name the target", () => {
  it("in statements, transactions and callbacks", async () => {
    const events: QueryEvent[] = []
    const { db } = setup({ onQuery: (event) => events.push(event) })
    const seen = () => events.splice(0).map((e) => [e.phase, e.operation, e.target])

    await one(db.replica)
    await one(db.replica)
    expect(seen()).toEqual([
      ["start", "SELECT", "replica:0"],
      ["end", "SELECT", "replica:0"],
      ["start", "SELECT", "replica:1"],
      ["end", "SELECT", "replica:1"],
    ])

    await db.transaction(async (trx) => {
      trx.afterCommit(() => {
        throw new Error("callback")
      })
      await one(trx)
    })
    expect(seen()).toEqual([
      ["start", "BEGIN", "primary"],
      ["start", "SELECT", "primary"],
      ["end", "SELECT", "primary"],
      ["end", "COMMIT", "primary"],
      ["error", undefined, "primary"],
    ])

    await db.replica.prepared(db.selectFrom("users").select("id").toCompiled<{}>()).many({})
    expect(seen()).toEqual([
      ["start", "SELECT", "replica:0"],
      ["end", "SELECT", "replica:0"],
    ])
  })

  it("and have none without replicas", async () => {
    const events: QueryEvent[] = []
    const { driver } = server("only")
    const db = sumak({
      dialect: sqliteDialect(),
      schema,
      driver,
      onQuery: (event) => events.push(event),
    })
    await db.selectFrom("users").select("id").many()
    expect(events.map((e) => e.target)).toEqual([undefined, undefined])
  })

  it("the OpenTelemetry span has it as db.sumak.target", async () => {
    const spans: unknown[] = []
    const tracer = {
      startSpan: (_: string, options?: { attributes?: Record<string, unknown> }) => {
        spans.push(options?.attributes?.["db.sumak.target"])
        return {
          setAttribute() {},
          setAttributes() {},
          setStatus() {},
          recordException() {},
          addEvent() {},
          end() {},
        }
      },
    }
    const { db } = setup({ onQuery: createOtelListener({ tracer: tracer as never }) })
    await one(db.replica)
    await one(db)
    expect(spans).toEqual(["replica:0", "primary"])
  })
})

describe("db.close()", () => {
  const closing = (name: string, log: string[], fail = false): Driver =>
    Object.assign(recordingDriver("single"), {
      close: async () => {
        log.push(name)
        if (fail) throw new Error(`${name} did not close`)
      },
    })

  it("closes the primary and every replica, and every later call is refused", async () => {
    const { db, primary, first, second } = setup()
    const { replica } = db
    await db.close()
    expect([primary, first, second].map(({ file }) => file.open)).toEqual([false, false, false])
    for (const from of [db, replica, db.replica]) {
      expect(await rejection(one(from))).toBeInstanceOf(ConnectionClosedError)
    }
  })

  it("closes the others when one fails, and rejects with that error", async () => {
    const log: string[] = []
    const driver = closing("primary", log)
    const db = withReplicas(sumak({ dialect: pgDialect(), schema, driver }), [
      closing("first", log, true),
      closing("second", log),
    ])
    expect(await rejection(db.close())).toMatchObject({ message: "first did not close" })
    expect(log.sort()).toEqual(["first", "primary", "second"])
  })

  it("await using closes all of them", async () => {
    const log: string[] = []
    {
      await using db = withReplicas(
        sumak({ dialect: pgDialect(), schema, driver: closing("primary", log) }),
        [closing("first", log)],
      )
      expect(db.definition).toBe(schema)
    }
    expect(log.sort()).toEqual(["first", "primary"])
  })
})
