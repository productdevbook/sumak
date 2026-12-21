import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import {
  FN_CASES,
  FN_FIXTURES,
  FN_TABLES,
  compileCase,
  normalizeRows,
} from "../helpers/function-cases.ts"
import { FN_EXPECTED } from "../helpers/function-expected.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"
import { sharedPglite } from "./shared-pglite.ts"

const pgDb = sumak({
  dialect: pgDialect({ version: 19 }),
  schema: defineSchema({ tables: FN_TABLES }),
})
const sqliteDb = sumak({
  dialect: liveSqliteDialect(),
  schema: defineSchema({ tables: FN_TABLES }),
})

interface SqliteHandle {
  exec(sql: string): void
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] }
  close(): void
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => SqliteHandle

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
  for (const statement of FN_FIXTURES.pg) await pg.exec(statement)
})

describe("function SQL runs on PGlite", () => {
  it.each(FN_CASES.filter((c) => !c.liveSkip?.includes("pg")).map((c) => [c.id, c] as const))(
    "%s",
    async (id, c) => {
      const expected = FN_EXPECTED[id]!.pg
      if ("unsupported" in expected) return
      if (id === "currval") await pg.query("SELECT nextval('fn_seq')")
      const { sql, params } = compileCase(pgDb, c)
      const rows = (await pg.query(sql, [...params])).rows as Record<string, unknown>[]
      if (expected.value) expect(normalizeRows(c, rows)).toEqual(expected.value)
    },
  )
})

describe("function SQL runs on SQLite", () => {
  it.each(FN_CASES.filter((c) => !c.liveSkip?.includes("sqlite")).map((c) => [c.id, c] as const))(
    "%s",
    (id, c) => {
      const expected = FN_EXPECTED[id]!.sqlite
      if ("unsupported" in expected) return
      const handle = new Database(":memory:")
      try {
        for (const statement of FN_FIXTURES.sqlite) handle.exec(statement)
        const { sql, params } = compileCase(sqliteDb, c)
        const rows = handle
          .prepare(sql)
          .all(...params.map((p) => (typeof p === "boolean" ? Number(p) : p)))
        if (expected.value) expect(normalizeRows(c, rows)).toEqual(expected.value)
      } finally {
        handle.close()
      }
    },
  )
})
