import { describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver, Row } from "../../src/driver/types.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import { boolean, serial, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: { t: { id: serial().primaryKey(), ok: boolean(), at: timestamp() } },
})

const rows: Row[] = [
  { ok: 1, at: "1970-01-01T00:00:00.000Z" },
  { ok: 0, at: "1970-01-01T00:00:01.000Z" },
]

const streaming: Driver = {
  async query() {
    return rows.map((r) => ({ ...r }))
  },
  async execute() {
    return { affected: 0 }
  },
  async *stream() {
    for (const row of rows) yield { ...row }
  },
}

const buffered: Driver = { query: streaming.query, execute: streaming.execute }

const collect = async (iterable: AsyncIterable<unknown>): Promise<unknown[]> => {
  const out: unknown[] = []
  for await (const row of iterable) out.push(row)
  return out
}

describe("stream() decodes each row", () => {
  it.each([
    ["a streaming driver", streaming],
    ["the buffered fallback", buffered],
  ] as const)("through %s", async (_name, driver) => {
    const db = sumak({ dialect: sqliteDialect(), driver, schema })
    expect(await collect(db.selectFrom("t").select("ok", "at").stream())).toEqual([
      { ok: true, at: new Date(0) },
      { ok: false, at: new Date(1000) },
    ])
  })

  it("decodes before the row's transform", async () => {
    const db = sumak({ dialect: sqliteDialect(), driver: streaming, schema })
    const seen: unknown[] = []
    db.hook("result:transform", (batch) => {
      seen.push(...batch.map((r) => r.ok))
      return batch
    })
    await collect(db.selectFrom("t").select("ok").stream())
    expect(seen).toEqual([true, false])
  })

  it("throws a ResultDecodeError for a row that cannot be decoded", async () => {
    const bad: Driver = {
      ...streaming,
      async *stream() {
        yield { at: "yesterday" }
      },
    }
    const db = sumak({ dialect: sqliteDialect(), driver: bad, schema })
    await expect(collect(db.selectFrom("t").select("at").stream())).rejects.toThrow(
      ResultDecodeError,
    )
  })
})
