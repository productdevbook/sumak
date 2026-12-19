import { expect } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import type { QueryRoot } from "../../src/query/select.ts"
import { queryRoot } from "../../src/query/select.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { ReadableDb } from "../../src/schema/schema-types.ts"
import { sumak } from "../../src/sumak.ts"

export const tables = {
  users: {
    id: serial().primaryKey(),
    name: text().notNull(),
    email: text(),
    age: integer().notNull(),
    active: boolean().notNull(),
    managerId: integer(),
    tenantId: integer().notNull(),
    deletedAt: text(),
  },
  posts: {
    id: serial().primaryKey(),
    userId: integer().notNull(),
    title: text().notNull(),
    views: integer().notNull(),
    tenantId: integer(),
  },
  tags: {
    postId: integer().notNull(),
    label: text().notNull(),
  },
}

const schema = defineSchema({ tables })

export function makeDb(dialect: Dialect, plugins: SumakPlugin[] = []) {
  return sumak({ dialect, schema, plugins })
}

export type DB = ReadableDb<typeof schema>

export function makeRoot(dialect: Dialect, plugins: SumakPlugin[] = []): QueryRoot<DB> {
  const db = makeDb(dialect, plugins)
  return queryRoot<DB>({ dialect, compile: (node) => db.compile(node) })
}

export const dialects = {
  pg: pgDialect({ version: 17 as number }),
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
  expected: Record<keyof typeof roots, Expected>,
): void {
  for (const name of Object.keys(roots) as (keyof typeof roots)[]) {
    const want = expected[name]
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
