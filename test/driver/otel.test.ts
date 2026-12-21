import type { PGlite } from "@electric-sql/pglite"
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, context, trace } from "@opentelemetry/api"
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { beforeAll, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver, QueryEvent } from "../../src/driver/types.ts"
import { combineListeners, createOtelListener, operationOf } from "../../src/otel.ts"
import type { InstrumentOptions } from "../../src/otel.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import { EVENT_BASE } from "./event-base.ts"

const schema = defineSchema({
  tables: {
    ot_users: {
      id: serial().primaryKey(),
      name: text().notNull().unique(),
      token: text().sensitive(),
    },
    ot_posts: { id: serial().primaryKey(), title: text().notNull() },
  },
})

let pg: PGlite

beforeAll(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE ot_users (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, token TEXT);
    CREATE TABLE ot_posts (id SERIAL PRIMARY KEY, title TEXT NOT NULL);
    INSERT INTO ot_users (name) VALUES ('A'), ('B');
  `)
})

function traced(
  options: Omit<InstrumentOptions, "tracer"> = {},
  driver: Driver = pgliteDriver(pg),
  dialect: Dialect = pgDialect(),
) {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  const tracer = provider.getTracer("test")
  const db = sumak({ dialect, driver, schema, onQuery: createOtelListener({ tracer, ...options }) })
  return { db, spans: () => exporter.getFinishedSpans() }
}

const failing = (error: unknown, dialect: SQLDialect = "pg"): Driver =>
  mockDriver(dialect, {
    connection: "single",
    query: () => Promise.reject(error),
    execute: () => Promise.reject(error),
  })

describe("createOtelListener with the OpenTelemetry SDK", () => {
  it("describes a read with the stable attribute names only", async () => {
    const { db, spans } = traced()
    await db.selectFrom("ot_users").select("id").label("users.ids").many()

    const [span, ...rest] = spans()
    expect(rest).toEqual([])
    expect(span!.name).toBe("SELECT ot_users")
    expect(span!.kind).toBe(SpanKind.CLIENT)
    expect(span!.status).toEqual({ code: SpanStatusCode.UNSET })
    expect(span!.attributes).toEqual({
      "db.system.name": "postgresql",
      "db.operation.name": "SELECT",
      "db.collection.name": "ot_users",
      "db.query.summary": "SELECT ot_users",
      "db.response.returned_rows": 2,
      "db.sumak.label": "users.ids",
    })
  })

  it("reports a CTE-prefixed INSERT as INSERT and names no single collection", async () => {
    const { db, spans } = traced()
    await db
      .insertInto("ot_posts")
      .with("u", db.selectFrom("ot_users").select("name"))
      .fromSelect(
        ["title"],
        db.selectFrom("ot_users").select(({ ot_users }) => ({ title: ot_users.name })),
      )
      .exec()

    const [span] = spans()
    expect(span!.name).toBe("INSERT ot_posts ot_users")
    expect(span!.attributes["db.operation.name"]).toBe("INSERT")
    expect(span!.attributes["db.collection.name"]).toBeUndefined()
    expect(span!.attributes["db.sumak.affected"]).toBe(2)
    expect(span!.attributes["db.response.returned_rows"]).toBeUndefined()
  })

  it("names a raw statement after the system", async () => {
    const { db, spans } = traced()
    await db.raw`SELECT 1 AS one`.many()
    expect(spans()[0]!.name).toBe("postgresql")
    expect(spans()[0]!.attributes).toEqual({
      "db.system.name": "postgresql",
      "db.response.returned_rows": 1,
    })
  })

  it("adds namespace, attributes, the SQL and the parameters only when asked", async () => {
    const { db, spans } = traced({
      namespace: "app|public",
      attributes: { "server.address": "db.internal", "server.port": 5432 },
      includeSql: true,
      params: "show",
      spanName: (event) => `db ${event.operation}`,
    })
    await db
      .selectFrom("ot_users")
      .select("id")
      .where(({ ot_users }) => ot_users.name.eq("A").and(ot_users.token.eq("t0ps3cret")))
      .many()

    const [span] = spans()
    expect(span!.name).toBe("db SELECT")
    expect(span!.attributes).toMatchObject({
      "db.namespace": "app|public",
      "server.address": "db.internal",
      "server.port": 5432,
      "db.query.text": 'SELECT "id" FROM "ot_users" WHERE (("name" = $1) AND ("token" = $2))',
      "db.query.parameter.0": '"A"',
      "db.query.parameter.1": "<redacted>",
    })
  })

  it("cuts the summary at 255 characters without splitting a name", async () => {
    const listenerSpans = traced()
    const tables = Array.from({ length: 30 }, (_, i) => `table_number_${i}`)
    const exporter = new InMemorySpanExporter()
    const tracer = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }).getTracer("t")
    const listener = createOtelListener({ tracer })
    const event = {
      ...EVENT_BASE,
      kind: "query",
      sql: "",
      params: [],
      id: 1,
      operation: "SELECT",
      tables,
    } as const
    listener({ ...event, phase: "start" })
    listener({ ...event, phase: "end", durationMs: 1, rowCount: 0 })
    const summary = String(exporter.getFinishedSpans()[0]!.attributes["db.query.summary"])
    expect(summary.length).toBeLessThanOrEqual(255)
    expect(summary.split(" ").slice(1)).toEqual(tables.slice(0, summary.split(" ").length - 1))
    expect(listenerSpans.spans()).toEqual([])
  })

  it.each([
    ["postgresql", pgDialect()],
    ["mysql", mysqlDialect()],
    ["mariadb", mysqlDialect({ flavor: "mariadb" })],
    ["sqlite", sqliteDialect()],
    ["microsoft.sql_server", mssqlDialect()],
  ] as [string, Dialect][])("db.system.name is %s", async (system, dialect) => {
    const { db, spans } = traced({}, failing(new Error("x"), dialect.name), dialect)
    await expect(db.selectFrom("ot_users").select("id").many()).rejects.toThrow()
    expect(spans()[0]!.attributes["db.system.name"]).toBe(system)
  })

  it("keeps the value of a duplicate key out of the span", async () => {
    const { db, spans } = traced({ includeSql: true, params: "redact" })
    const secret = "duplicate-secret-value"
    await db.insertInto("ot_users").values({ name: secret }).exec()
    await expect(db.insertInto("ot_users").values({ name: secret }).exec()).rejects.toThrow()

    const failed = spans()[1]!
    expect(failed.status.code).toBe(SpanStatusCode.ERROR)
    expect(failed.attributes["error.type"]).toBe("23505")
    expect(failed.attributes["db.response.status_code"]).toBe("23505")
    expect(failed.attributes["db.query.parameter.0"]).toBe("<string>")
    expect(failed.events).toHaveLength(1)
    const seen = JSON.stringify([failed.name, failed.status, failed.attributes, failed.events])
    expect(seen).not.toContain(secret)
  })

  it("error.type falls back to the error name", async () => {
    const byName = traced({}, failing(new TypeError("x")))
    await expect(byName.db.selectFrom("ot_users").select("id").many()).rejects.toThrow()
    expect(byName.spans()[0]!.attributes["error.type"]).toBe("DbError")
    expect(byName.spans()[0]!.attributes["db.response.status_code"]).toBeUndefined()

    const other = traced({}, failing("a string"))
    await expect(other.db.selectFrom("ot_users").select("id").many()).rejects.toMatchObject({
      cause: "a string",
    })
    expect(other.spans()[0]!.attributes["error.type"]).toBe("DbError")
  })

  it("with api, the statements are children of the transaction span", async () => {
    const { db, spans } = traced({ api: { context, trace } })
    await db.transaction(
      async (tx) => {
        await tx.selectFrom("ot_users").select("id").many()
        await tx.selectFrom("ot_posts").select("id").many()
      },
      { label: "report" },
    )

    const [first, second, transaction, ...rest] = spans()
    expect(rest).toEqual([])
    expect(transaction!.name).toBe("transaction postgresql")
    expect(transaction!.kind).toBe(SpanKind.INTERNAL)
    expect(transaction!.status.code).toBe(SpanStatusCode.UNSET)
    expect(transaction!.attributes).toEqual({
      "db.system.name": "postgresql",
      "db.sumak.label": "report",
    })
    expect(transaction!.parentSpanContext).toBeUndefined()
    for (const child of [first!, second!]) {
      expect(child.parentSpanContext?.spanId).toBe(transaction!.spanContext().spanId)
      expect(child.spanContext().traceId).toBe(transaction!.spanContext().traceId)
    }
  })

  it("keeps the active context of the caller as the base of a child", async () => {
    const key = Symbol("request")
    const active = ROOT_CONTEXT.setValue(key, "r1")
    const bases: unknown[] = []
    const { db } = traced({
      api: {
        context: { active: () => active },
        trace: {
          setSpan: (base, span) => {
            bases.push(base)
            return trace.setSpan(base as typeof active, span as never)
          },
        },
      },
    })
    await db.transaction((tx) => tx.selectFrom("ot_users").select("id").many())
    expect(bases).toEqual([active])
  })

  it("without api, spans are siblings", async () => {
    const { db, spans } = traced()
    await db.transaction((tx) => tx.selectFrom("ot_users").select("id").many())
    expect(spans().map((span) => span.parentSpanContext)).toEqual([undefined, undefined])
  })

  it("a rolled-back transaction ends with an error status and no message of the cause", async () => {
    const { db, spans } = traced()
    await expect(
      db.transaction(async () => {
        throw new TypeError("card 4242")
      }),
    ).rejects.toThrow()
    const [span] = spans()
    expect(span!.status).toEqual({ code: SpanStatusCode.ERROR, message: "TypeError" })
    expect(span!.attributes["error.type"]).toBe("TypeError")
    expect(JSON.stringify(span!.events)).not.toContain("4242")
  })

  it("ignores an end without a start", () => {
    const exporter = new InMemorySpanExporter()
    const tracer = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }).getTracer("t")
    createOtelListener({ tracer })({
      ...EVENT_BASE,
      phase: "end",
      kind: "query",
      sql: "SELECT 1",
      params: [],
      id: 9999,
      durationMs: 1,
    })
    expect(exporter.getFinishedSpans()).toEqual([])
  })
})

const started: QueryEvent = {
  ...EVENT_BASE,
  phase: "start",
  kind: "query",
  sql: "X",
  params: [],
  id: 1,
}

describe("combineListeners", () => {
  it("calls each listener in order", () => {
    const calls: string[] = []
    combineListeners(
      (e) => calls.push(`a:${e.phase}`),
      (e) => calls.push(`b:${e.phase}`),
    )(started)
    expect(calls).toEqual(["a:start", "b:start"])
  })

  it("calls every listener, then throws the first error again", () => {
    const calls: string[] = []
    const combined = combineListeners(
      () => {
        throw new Error("first")
      },
      () => {
        throw new Error("second")
      },
      (e) => calls.push(e.phase),
    )
    expect(() => combined(started)).toThrow("first")
    expect(calls).toEqual(["start"])
  })

  it("hands the rejection of an async listener to the caller", async () => {
    const combined = combineListeners(
      () => {},
      async () => {
        throw new Error("late")
      },
    )
    await expect(combined(started)).rejects.toThrow("late")
  })
})

describe("operationOf", () => {
  it("is the operation of the event, never the SQL text", () => {
    expect(operationOf({ ...started, sql: "WITH x AS (…) INSERT", operation: "INSERT" })).toBe(
      "INSERT",
    )
    expect(operationOf({ ...started, sql: "SELECT 1" })).toBeUndefined()
  })
})
