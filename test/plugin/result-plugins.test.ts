import { describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver, Row } from "../../src/driver/types.ts"
import { AbortError, InvalidConfigError, RawResultNotScopedError } from "../../src/index.ts"
import { dataMasking, subjectType } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), email: text(), full_name: text() } },
})

const rows = (): Row[] => [
  { id: 1, email: "alice@example.com", full_name: "Alice" },
  { id: 2, email: "bob@example.com", full_name: "Bob" },
]

const streaming: Driver = {
  async query() {
    return rows()
  },
  async execute() {
    return { affected: 0 }
  },
  async *stream() {
    yield* rows()
  },
}

const buffered: Driver = { query: streaming.query, execute: streaming.execute }

const collect = async (iterable: AsyncIterable<unknown>): Promise<unknown[]> => {
  const out: unknown[] = []
  for await (const row of iterable) out.push(row)
  return out
}

const camelKeys: SumakPlugin = {
  name: "camel-keys",
  perRow: true,
  transformResult: (rows) =>
    rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key.replaceAll(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
          value,
        ]),
      ),
    ),
}

const rowWise: SumakPlugin = {
  name: "row-wise",
  transformResult: (r) => r,
}

describe("perRow result plugins on stream()", () => {
  it("runs the built-in result plugins on a streamed row", async () => {
    const db = sumak({
      dialect: sqliteDialect(),
      driver: streaming,
      schema,
      plugins: [
        dataMasking({ rules: [{ column: "email", mask: "partial" }] }),
        camelKeys,
        subjectType({ tables: { users: "User" } }),
      ],
    })
    expect(
      await collect(db.selectFrom("users").select("id", "email", "full_name").stream()),
    ).toEqual([
      { id: 1, email: "al***", fullName: "Alice", __typename: "User" },
      { id: 2, email: "bo***", fullName: "Bob", __typename: "User" },
    ])
  })

  it("runs a plugin that declares perRow: true", async () => {
    const seen: number[] = []
    const plugin: SumakPlugin = {
      name: "counter",
      perRow: true,
      transformResult(r) {
        seen.push(r.length)
        return r
      },
    }
    const db = sumak({ dialect: sqliteDialect(), driver: streaming, schema, plugins: [plugin] })
    await collect(db.selectFrom("users").select("id").stream())
    expect(seen).toEqual([1, 1])
  })

  it("throws at call time for a plugin without it, before any row is read", () => {
    const db = sumak({ dialect: sqliteDialect(), driver: streaming, schema, plugins: [rowWise] })
    const call = () => db.selectFrom("users").select("id").stream()
    expect(call).toThrow(InvalidConfigError)
    expect(call).toThrow(
      'plugin "row-wise" has transformResult without perRow: true, so it cannot run on stream()',
    )
  })

  it("still lets .many() run a plugin without perRow", async () => {
    const db = sumak({ dialect: sqliteDialect(), driver: streaming, schema, plugins: [rowWise] })
    expect(await db.selectFrom("users").select("id").many()).toHaveLength(2)
  })

  it("a plugin with no transformResult does not block stream()", async () => {
    const plugin: SumakPlugin = { name: "nothing" }
    const db = sumak({ dialect: sqliteDialect(), driver: streaming, schema, plugins: [plugin] })
    expect(await collect(db.selectFrom("users").select("id").stream())).toHaveLength(2)
  })
})

describe("dataMasking on db.raw rows", () => {
  const mask = dataMasking({ rules: [{ column: "email", mask: "email" }] })

  it("masks a configured column by its name", async () => {
    const db = sumak({ dialect: sqliteDialect(), driver: buffered, schema, plugins: [mask] })
    const out = await db.raw`SELECT id, email FROM users`.many()
    expect(out.map((r) => r.email)).toEqual(["al***@example.com", "bo***@example.com"])
  })

  it("throws RawResultNotScopedError when no configured column is among the columns", async () => {
    const driver: Driver = { ...buffered, query: async () => [{ x: "alice@example.com" }] }
    const db = sumak({ dialect: sqliteDialect(), driver, schema, plugins: [mask] })
    const error = await db.raw`SELECT email AS x FROM users`.many().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RawResultNotScopedError)
    expect((error as RawResultNotScopedError).code).toBe("SUMAK_RESULT_NOT_SCOPED")
    expect((error as RawResultNotScopedError).columns).toEqual(["email"])
  })

  it("does not throw for an empty result", async () => {
    const driver: Driver = { ...buffered, query: async () => [] }
    const db = sumak({ dialect: sqliteDialect(), driver, schema, plugins: [mask] })
    expect(await db.raw`SELECT email FROM users`.many()).toEqual([])
  })
})

describe("the buffered stream fallback", () => {
  it("checks the signal between rows", async () => {
    const db = sumak({ dialect: sqliteDialect(), driver: buffered, schema })
    const controller = new AbortController()
    const seen: unknown[] = []
    const run = async () => {
      for await (const row of db
        .selectFrom("users")
        .select("id")
        .stream({ signal: controller.signal })) {
        seen.push(row)
        controller.abort()
      }
    }
    await expect(run()).rejects.toBeInstanceOf(AbortError)
    expect(seen).toHaveLength(1)
  })
})
