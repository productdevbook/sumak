import { expect } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { QueryRoot } from "../../src/query/select.ts"
import { queryRoot } from "../../src/query/select.ts"
import { boolean, integer, jsonb, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { ReadableDb } from "../../src/schema/schema-types.ts"
import { sumak } from "../../src/sumak.ts"

export const tables = {
  events: {
    id: serial().primaryKey(),
    name: text().notNull(),
    label: text(),
    score: integer(),
    points: integer().notNull(),
    active: boolean().notNull(),
    at: timestamp(),
    doc: jsonb(),
  },
  items: {
    id: serial().primaryKey(),
    eventId: integer().notNull(),
    price: integer().notNull(),
  },
}

const schema = defineSchema({ tables })

export function makeDb(dialect: Dialect) {
  return sumak({ dialect, schema })
}

export type DB = ReadableDb<typeof schema>

export function makeRoot(dialect: Dialect): QueryRoot<DB> {
  const db = makeDb(dialect)
  return queryRoot<DB>({ dialect, compile: (node) => db.compile(node) })
}

export const dialects = {
  pg: pgDialect({ version: 17 }),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect({ version: 2022 }),
} as const

export const roots = {
  pg: makeRoot(dialects.pg),
  mysql: makeRoot(dialects.mysql),
  sqlite: makeRoot(dialects.sqlite),
  mssql: makeRoot(dialects.mssql),
} as const

type Expected = readonly [sql: string, params?: readonly unknown[]] | { throws: string }

export function expectSql(
  build: (q: QueryRoot<DB>) => { toSQL(): { sql: string; params: readonly unknown[] } },
  expected: Partial<Record<keyof typeof roots, Expected>>,
): void {
  for (const name of Object.keys(roots) as (keyof typeof roots)[]) {
    const want = expected[name]
    if (want === undefined) continue
    if ("throws" in want) {
      expect(() => build(roots[name]).toSQL(), name).toThrow(want.throws)
    } else {
      const got = build(roots[name]).toSQL()
      expect({ sql: got.sql, params: got.params }, name).toEqual({
        sql: want[0],
        params: want[1] ?? [],
      })
    }
  }
}
