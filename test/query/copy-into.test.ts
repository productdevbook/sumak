import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { BatchStatement, Driver, QueryEvent } from "../../src/driver/types.ts"
import {
  ConnectionClosedError,
  InvalidArgumentError,
  InvalidParameterError,
  InvalidQueryError,
  QueryTimeoutError,
  RowScopeError,
  UnsupportedDriverFeatureError,
} from "../../src/errors.ts"
import { audit, caslAuthz, multiTenant, sql } from "../../src/index.ts"
import type { SumakConfig } from "../../src/index.ts"
import { boolean, bytea, integer, jsonb, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { clientError } from "../helpers/errors.ts"

let codes = 0
const schema = defineSchema({
  tables: {
    notes: { id: integer().notNull(), body: text() },
    orders: { id: integer().notNull(), tenant_id: integer().notNull() },
    tokens: {
      id: integer().notNull(),
      code: text()
        .notNull()
        .$defaultFn(() => `c${++codes}`),
    },
    kinds: {
      ok: boolean(),
      at: timestamptz(),
      data: jsonb(),
      raw: bytea(),
      tags: text().array(),
    },
    stamped: {
      id: integer().notNull(),
      created_at: timestamptz(),
      updated_at: timestamptz(),
    },
  },
})

type Config = Partial<
  Pick<SumakConfig<typeof schema>, "plugins" | "maxParameters" | "onQuery" | "sqlComments">
>
type How = "copy" | "insert" | "batch" | "none"

function setup(how: How, config: Config = {}, failAt?: number, commitFailures: Error[] = []) {
  const log: string[] = []
  const params: (readonly unknown[])[] = []
  const chunks: string[] = []
  const batches: (readonly BatchStatement[])[] = []
  let statements = 0
  const rowsIn = (text: string) => text.split("VALUES")[1]?.split("), (").length ?? 0
  const driver: Omit<Driver, "capabilities"> = {
    ...(how === "copy" || how === "insert" ? { connection: "single" as const } : {}),
    query: async () => [],
    async execute(text, given) {
      log.push(text)
      const lost = text === "COMMIT" ? commitFailures.shift() : undefined
      if (lost) throw lost
      if (text.startsWith("INSERT")) {
        params.push(given)
        if (failAt === statements++) throw new Error("refused")
      }
      return { affected: rowsIn(text) }
    },
    ...(how === "copy"
      ? {
          async copy(text: string, data: AsyncIterable<string>) {
            log.push(text)
            for await (const chunk of data) chunks.push(chunk)
            return chunks.join("").split("\n").length - 1
          },
        }
      : {}),
    ...(how === "batch"
      ? {
          async batch(list: readonly BatchStatement[]) {
            batches.push(list)
            return list.map((s) => ({ affected: rowsIn(s.sql) }))
          },
        }
      : {}),
  }
  const db = sumak({
    dialect: pgDialect(),
    schema,
    driver: mockDriver("pg", driver, how === "batch" ? { transactions: "batch" } : {}),
    ...config,
  })
  return { db, log, params, chunks, batches }
}

const notes = (count: number) => Array.from({ length: count }, (_, id) => ({ id, body: `b${id}` }))

describe("db.copyInto() with COPY", () => {
  it("sends the rows as text, a hundred at a time", async () => {
    const { db, log, chunks } = setup("copy")
    expect(await db.copyInto("notes", notes(250))).toEqual({ rows: 250, method: "copy" })
    expect(log).toEqual(['COPY "notes" ("id", "body") FROM STDIN'])
    expect(chunks.map((c) => c.split("\n").length - 1)).toEqual([100, 100, 50])
    expect(chunks[0]!.startsWith("0\tb0\n1\tb1\n")).toBe(true)
  })

  it("encodes values as their columns do", async () => {
    const { db, chunks } = setup("copy")
    const row = {
      ok: true,
      at: new Date(0),
      data: { a: "x\ny" },
      raw: new Uint8Array([1, 171]),
      tags: ["a", 'b"c'],
    }
    await db.copyInto("kinds", [row])
    expect(chunks).toEqual([
      't\t1970-01-01T00:00:00.000Z\t{"a":"x\\\\ny"}\t\\\\x01ab\t{"a","b\\\\"c"}\n',
    ])
  })

  it("writes null, and the columns in the order of the first row", async () => {
    const { db, chunks } = setup("copy")
    await db.copyInto("notes", [
      { id: 1, body: null },
      { body: "two", id: 2 },
    ])
    expect(chunks).toEqual(["1\t\\N\n2\ttwo\n"])
  })

  it("calls $defaultFn for each row and takes the tenant column of the plugin", async () => {
    codes = 0
    const plugins = [multiTenant({ tables: ["orders"], tenantId: 7 })]
    const { db, log, chunks } = setup("copy", { plugins })
    await db.copyInto("tokens", [{ id: 1 }, { id: 2 }])
    await db.copyInto("orders", [{ id: 1 } as never])
    expect(log).toEqual([
      'COPY "tokens" ("id", "code") FROM STDIN',
      'COPY "orders" ("id", "tenant_id") FROM STDIN',
    ])
    expect(chunks).toEqual(["1\tc1\n2\tc2\n", "1\t7\n"])
  })

  it("is one savepoint inside a transaction", async () => {
    const { db, log } = setup("copy")
    await db.transaction((trx) => trx.copyInto("notes", notes(1)))
    expect(log).toEqual([
      "BEGIN",
      'SAVEPOINT "sumak_sp_1"',
      'COPY "notes" ("id", "body") FROM STDIN',
      'RELEASE SAVEPOINT "sumak_sp_1"',
      "COMMIT",
    ])
  })

  it("reports the statement and its label", async () => {
    const events: QueryEvent[] = []
    const { db, log } = setup("copy", { sqlComments: true, onQuery: (e) => void events.push(e) })
    await db.copyInto("notes", notes(3), { label: "load" })
    expect(log).toEqual(['/* label=load */ COPY "notes" ("id", "body") FROM STDIN'])
    expect(events).toMatchObject([
      {
        phase: "start",
        kind: "execute",
        operation: "COPY",
        table: "notes",
        tables: ["notes"],
        label: "load",
        params: [],
      },
      { phase: "end", operation: "COPY", affected: 3 },
    ])
  })
})

describe("db.copyInto() without COPY", () => {
  it("inserts chunk by chunk in one transaction, reading only what a chunk holds", async () => {
    const { db, log, params } = setup("insert", { maxParameters: 6 })
    const reads: number[] = []
    const source = function* () {
      for (const row of notes(7)) {
        reads.push(params.length)
        yield row
      }
    }
    expect(await db.copyInto("notes", source())).toEqual({ rows: 7, method: "insert" })
    expect(params.map((p) => p.length / 2)).toEqual([3, 3, 1])
    expect([log[0], log.at(-1)]).toEqual(["BEGIN", "COMMIT"])
    expect(reads).toEqual([0, 0, 0, 1, 1, 1, 2])
  })

  it("sends a source that fits one statement without a transaction", async () => {
    const { db, log } = setup("insert")
    expect(await db.copyInto("notes", notes(2))).toEqual({ rows: 2, method: "insert" })
    expect(log).toEqual(['INSERT INTO "notes" ("id", "body") VALUES ($1, $2), ($3, $4)'])
  })

  it("reports the operation INSERT", async () => {
    const events: QueryEvent[] = []
    const { db } = setup("insert", { onQuery: (e) => void events.push(e) })
    await db.copyInto("notes", notes(2))
    expect(events.map((e) => e.operation)).toEqual(["INSERT", "INSERT"])
  })

  it("rolls back what was written when a chunk fails, and names it", async () => {
    const { db, log } = setup("insert", { maxParameters: 4 }, 1)
    await expect(db.copyInto("notes", notes(6))).rejects.toMatchObject({ batchIndex: 1 })
    expect(log.at(-1)).toBe("ROLLBACK")
  })

  it("is one savepoint inside a transaction", async () => {
    const { db, log } = setup("insert", { maxParameters: 4 })
    await db.transaction((trx) => trx.copyInto("notes", notes(3), { label: "x" }))
    expect(log.filter((s) => !s.startsWith("INSERT"))).toEqual([
      "BEGIN",
      'SAVEPOINT "sumak_sp_1"',
      'RELEASE SAVEPOINT "sumak_sp_1"',
      "COMMIT",
    ])
  })

  it("hands a driver that only has batch() everything in one call", async () => {
    const { db, batches } = setup("batch", { maxParameters: 4 })
    expect(await db.copyInto("notes", notes(5))).toEqual({ rows: 5, method: "insert" })
    expect(batches.map((b) => b.map((s) => s.params.length))).toEqual([[4, 4, 2]])
  })

  it("is refused by a driver that has no way to undo it", async () => {
    const { db, log } = setup("none")
    await expect(db.copyInto("notes", notes(1))).rejects.toBeInstanceOf(
      UnsupportedDriverFeatureError,
    )
    expect(log).toEqual([])
  })

  it("keeps to 1000 rows a statement on SQL Server", async () => {
    const sizes: number[] = []
    const driver = mockDriver("mssql", {
      connection: "single",
      query: async () => [],
      async execute(text, params) {
        if (params.length > 0) sizes.push(params.length)
        return { affected: params.length }
      },
    })
    const db = sumak({ dialect: mssqlDialect(), schema, driver })
    const ids = Array.from({ length: 2100 }, (_, id) => ({ id }))
    expect(await db.copyInto("notes", ids)).toEqual({ rows: 2100, method: "insert" })
    expect(sizes).toEqual([1000, 1000, 100])
  })
})

describe.each(["copy", "insert"] as const)("db.copyInto() by %s", (how) => {
  it("sends nothing for an empty source", async () => {
    const { db, log } = setup(how)
    expect(await db.copyInto("notes", [])).toEqual({ rows: 0, method: how })
    expect(log).toEqual([])
  })

  it("refuses a row with other columns than the first", async () => {
    const { db } = setup(how)
    await expect(db.copyInto("notes", [{ id: 1, body: "a" }, { id: 2 }])).rejects.toThrow(
      new InvalidArgumentError(
        "row 2 of db.copyInto() has the columns [id], the first has [id, body].",
      ),
    )
  })

  it("rejects with the error of the source, and closes a source it leaves", async () => {
    const { db } = setup(how)
    const broken = new Error("file is gone")
    let closed = false
    const throwing = async function* () {
      yield* notes(1)
      throw broken
    }
    const leaving = async function* () {
      try {
        yield* notes(1)
        yield { id: Number.NaN, body: "bad" }
        yield* notes(5000)
      } finally {
        closed = true
      }
    }
    await expect(db.copyInto("notes", throwing())).rejects.toBe(broken)
    await expect(db.copyInto("notes", leaving())).rejects.toBeInstanceOf(InvalidParameterError)
    expect(closed).toBe(true)
  })

  it("refuses an expression in a row, or from a plugin, before it sends anything", async () => {
    const { db, log } = setup(how, { plugins: [audit({ tables: ["stamped"] })] })
    const row = { id: 1, body: sql<string>`now()::text` }
    await expect(db.copyInto("notes", [row])).rejects.toBeInstanceOf(InvalidQueryError)
    await expect(db.copyInto("stamped", [{ id: 1 }])).rejects.toBeInstanceOf(InvalidQueryError)
    expect(log).toEqual([])
  })

  it("refuses a row of another tenant", async () => {
    const { db, log } = setup(how, {
      plugins: [multiTenant({ tables: ["orders"], tenantId: 7 })],
    })
    const rows = [
      { id: 1, tenant_id: 7 },
      { id: 2, tenant_id: 8 },
    ]
    await expect(db.copyInto("orders", rows)).rejects.toBeInstanceOf(RowScopeError)
    expect(log).toEqual([])
  })

  it("is not checked by caslAuthz, which checks no INSERT", async () => {
    const { cannot, build } = new AbilityBuilder(createMongoAbility)
    cannot("create", "notes")
    const plain = setup(how)
    const { db, log } = setup(how, {
      plugins: [caslAuthz({ ability: build(), subjects: { notes: "notes" } })],
    })
    expect(await db.copyInto("notes", notes(3))).toEqual(await plain.db.copyInto("notes", notes(3)))
    expect(log).toEqual(plain.log)
  })

  it("gives the plugins the context of the instance", async () => {
    const { db, params, chunks } = setup(how, {
      plugins: [multiTenant({ tables: ["orders"], tenantId: (ctx) => ctx.tenantId })],
    })
    await db.withContext({ tenantId: 9 }).copyInto("orders", [{ id: 1 } as never])
    expect(how === "copy" ? chunks : params).toEqual(how === "copy" ? ["1\t9\n"] : [[1, 9]])
  })

  it("sends nothing once the database is closed", async () => {
    const { db, log } = setup(how)
    await db.close()
    await expect(db.copyInto("notes", notes(1))).rejects.toBeInstanceOf(ConnectionClosedError)
    expect(log).toEqual([])
  })

  describe("in a transaction that runs again", () => {
    const again = () => clientError("could not serialize access", { code: "40001" })
    const retry = { attempts: 3, backoffMs: () => 0 }
    const generated = async function* () {
      yield* notes(2)
    }
    const oneShot = {
      "a generator": generated,
      "a stream": () =>
        new ReadableStream({
          start(controller) {
            for (const row of notes(2)) controller.enqueue(row)
            controller.close()
          },
        }),
    }

    it.each(Object.keys(oneShot) as (keyof typeof oneShot)[])(
      "refuses %s the first run has read",
      async (kind) => {
        const { db, log } = setup(how, {}, undefined, [again()])
        const source = oneShot[kind]() as unknown as AsyncIterable<{ id: number; body: string }>
        await expect(
          db.transaction((trx) => trx.copyInto("notes", source), { retry }),
        ).rejects.toBeInstanceOf(InvalidArgumentError)
        expect(log.filter((s) => s === "BEGIN")).toHaveLength(2)
        expect(log.at(-1)).toBe("ROLLBACK")
      },
    )

    it("writes an array, or a source made in the callback, on every run", async () => {
      const list = notes(2)
      for (const source of [() => list, generated]) {
        const { db, log } = setup(how, {}, undefined, [again()])
        await db.transaction((trx) => trx.copyInto("notes", source()), { retry })
        expect(log.filter((s) => /^(?:COPY|INSERT)/.test(s))).toHaveLength(2)
        expect(log.at(-1)).toBe("COMMIT")
      }
    })
  })

  it("stops a silent source when the time is up", async () => {
    const { db } = setup(how)
    const source = async function* () {
      yield* notes(1)
      await new Promise(() => {})
    }
    await expect(db.copyInto("notes", source(), { timeoutMs: 5 })).rejects.toBeInstanceOf(
      QueryTimeoutError,
    )
  })

  it.each([null, 5, "rows", {}])("takes an iterable only, not %j", async (rows) => {
    const { db } = setup(how)
    await expect(db.copyInto("notes", rows as never)).rejects.toBeInstanceOf(InvalidArgumentError)
  })
})
