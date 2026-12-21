import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Engine } from "../../src/dialect/types.ts"
import type { OnQueryListener } from "../../src/driver/types.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { recordingDriver } from "../driver/recording-driver.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull() },
    posts: { id: serial().primaryKey(), userId: text() },
  },
})

type Attributes = Record<string, string>

interface Histogram {
  record(seconds: number, attributes: Attributes): void
}

// The example starts here. BUCKETS and SYSTEM follow the OpenTelemetry database conventions.
const BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

const SYSTEM: Record<Engine, string> = {
  pg: "postgresql",
  mysql: "mysql",
  mariadb: "mariadb",
  sqlite: "sqlite",
  mssql: "microsoft.sql_server",
}

function queryMetrics(duration: Histogram): OnQueryListener {
  return (event) => {
    if (event.phase === "start" || event.kind === "transaction") return
    const attributes: Attributes = { "db.system.name": SYSTEM[event.engine] }
    if (event.operation) attributes["db.operation.name"] = event.operation
    if (event.tables.length === 1) attributes["db.collection.name"] = event.tables[0]!
    if (event.phase === "error") {
      attributes["error.type"] = event.error instanceof Error ? event.error.name : "_OTHER"
    }
    duration.record(event.durationMs / 1000, attributes)
  }
}
// The example ends here.

function histogram(name: string, buckets: readonly number[]) {
  const series = new Map<string, { attributes: Attributes; counts: number[]; sum: number }>()
  return {
    name,
    series: () => [...series.values()],
    record(value: number, attributes: Attributes) {
      const key = JSON.stringify(attributes)
      const found = series.get(key) ?? {
        attributes,
        counts: Array.from({ length: buckets.length + 1 }, () => 0),
        sum: 0,
      }
      const at = buckets.findIndex((bound) => value <= bound)
      found.counts[at === -1 ? buckets.length : at]!++
      found.sum += value
      series.set(key, found)
    },
  }
}

describe("db.client.operation.duration from query events", () => {
  it("has one series per operation, table and error, in seconds", async () => {
    const duration = histogram("db.client.operation.duration", BUCKETS)
    const db = sumak({
      dialect: pgDialect(),
      schema,
      driver: recordingDriver("single", (sql) => sql.startsWith("DELETE")),
      onQuery: queryMetrics(duration),
    })

    await db.transaction(async (tx) => {
      await tx.selectFrom("users").select("id").many()
      await tx.selectFrom("users").select("name").many()
    })
    await db
      .insertInto("posts")
      .with("u", db.selectFrom("users").select("name"))
      .values({ userId: "1" })
      .exec()
    await expect(db.deleteFrom("users").allRows().exec()).rejects.toThrow()
    await db.raw`SELECT 1`.many()

    const seen = duration.series().map(({ attributes, counts }) => ({
      attributes,
      count: counts.reduce((a, b) => a + b, 0),
    }))
    const system = { "db.system.name": "postgresql" }
    expect(seen).toEqual([
      {
        attributes: {
          ...system,
          "db.operation.name": "SELECT",
          "db.collection.name": "users",
        },
        count: 2,
      },
      { attributes: { ...system, "db.operation.name": "INSERT" }, count: 1 },
      {
        attributes: {
          ...system,
          "db.operation.name": "DELETE",
          "db.collection.name": "users",
          "error.type": "DbError",
        },
        count: 1,
      },
      { attributes: system, count: 1 },
    ])
  })

  it("records seconds, not milliseconds", () => {
    const recorded: number[] = []
    queryMetrics({ record: (seconds) => recorded.push(seconds) })({
      phase: "end",
      kind: "query",
      sql: "",
      params: [],
      sensitiveParams: [],
      engine: "pg",
      tables: [],
      depth: 0,
      attempt: 1,
      id: 1,
      durationMs: 250,
    })
    expect(recorded).toEqual([0.25])
  })
})
