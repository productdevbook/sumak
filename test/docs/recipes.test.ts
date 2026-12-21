import { AsyncLocalStorage } from "node:async_hooks"

import { context, trace } from "@opentelemetry/api"
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { afterEach, describe, expect, it, vi } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { createOtelListener } from "../../src/otel.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { recordingDriver, tick } from "../driver/recording-driver.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("recipes for query events", () => {
  it("warns about slow queries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const now = vi.spyOn(performance, "now")
    const db = sumak({
      dialect: pgDialect(),
      schema,
      driver: recordingDriver("single"),
      log: (event) => {
        if (event.phase === "end" && event.durationMs > 200) {
          console.warn("slow query", event.durationMs, event.sql, event.params)
        }
      },
    })
    const find = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq("ada"))

    now.mockReturnValueOnce(0).mockReturnValueOnce(12)
    await find.many()
    expect(warn).not.toHaveBeenCalled()

    now.mockReturnValueOnce(0).mockReturnValueOnce(350)
    await find.many()
    expect(warn.mock.calls).toEqual([
      ["slow query", 350, 'SELECT "id" FROM "users" WHERE ("name" = $1)', ["<string>"]],
    ])
  })

  it("traces statements under their transaction", async () => {
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    })
    const db = sumak({
      dialect: pgDialect(),
      schema,
      driver: recordingDriver("single"),
      onQuery: createOtelListener({
        tracer: provider.getTracer("app"),
        api: { context, trace },
      }),
    })
    await db.transaction((tx) => tx.selectFrom("users").select("id").many())

    const [select, transaction] = exporter.getFinishedSpans()
    expect([select!.name, transaction!.name]).toEqual(["SELECT users", "transaction postgresql"])
    expect(select!.parentSpanContext?.spanId).toBe(transaction!.spanContext().spanId)
  })

  it("puts the request id on every line", async () => {
    const lines: string[] = []
    const request = new AsyncLocalStorage<{ requestId: string }>()
    const slow: Driver = mockDriver("pg", {
      connection: "pooled",
      query: async () => {
        await tick()
        return []
      },
      execute: async () => ({ affected: 0 }),
    })
    const db = sumak({
      dialect: pgDialect(),
      schema,
      driver: slow,
      log: (event) => {
        if (event.phase === "end") {
          lines.push(`[${request.getStore()?.requestId}] ${event.operation} ${event.table}`)
        }
      },
    })
    const handle = (requestId: string) =>
      request.run({ requestId }, () => db.selectFrom("users").select("id").many())
    await Promise.all([handle("r1"), handle("r2")])
    expect(lines.toSorted()).toEqual(["[r1] SELECT users", "[r2] SELECT users"])
  })
})
