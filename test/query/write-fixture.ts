import { expect } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { audit, multiTenant, optimisticLock, softDelete } from "../../src/plugin/factories.ts"
import { SoftDeletePlugin } from "../../src/plugin/soft-delete.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { queryRoot } from "../../src/query/select.ts"
import type { QueryRoot } from "../../src/query/select.ts"
import { sql } from "../../src/query/sql.ts"
import { writeRoot } from "../../src/query/write-root.ts"
import type { WriteRoot } from "../../src/query/write-root.ts"
import type { WriteContext } from "../../src/query/write.ts"
import { boolean, integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { ReadableDb } from "../../src/schema/schema-types.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"

export const wtables = {
  users: {
    id: serial().primaryKey(),
    name: text().notNull(),
    email: text(),
    age: integer().notNull(),
    role: text().notNull().defaultTo("member"),
    active: boolean().notNull().defaultTo(true),
    tenant_id: integer().notNull(),
    deleted_at: timestamp(),
    created_at: timestamp(),
    updated_at: timestamp(),
    version: integer(),
  },
  posts: {
    id: serial().primaryKey(),
    user_id: integer().notNull(),
    title: text().notNull(),
    views: integer().notNull().defaultTo(0),
    tenant_id: integer(),
    deleted_at: timestamp(),
  },
  staging: {
    email: text().notNull(),
    name: text().notNull(),
    age: integer().notNull(),
  },
  notes: {
    id: serial().primaryKey(),
    body: text(),
  },
  ledger: {
    id: serial().primaryKey(),
    price: integer().notNull(),
    qty: integer().notNull(),
    total: integer().generatedAlwaysAs(sql`price * qty`, { stored: true }),
  },
}

const wschema = defineSchema({ tables: wtables })

export function makeDb<D extends SQLDialect>(
  dialect: Dialect<D>,
  plugins: SumakPlugin[] = [],
  driver?: Driver,
) {
  return sumak({ dialect, schema: wschema, plugins, ...(driver ? { driver } : {}) })
}

export type WDB = ReadableDb<typeof wschema>

function softDeleteResolver(plugins: SumakPlugin[]): WriteContext["softDelete"] {
  const plugin = plugins.find((p): p is SoftDeletePlugin => p instanceof SoftDeletePlugin)
  if (!plugin) return undefined
  return (table) => {
    const cfg = plugin.getConfig()
    if (!cfg.tables.has(table)) {
      throw new Error(`Table "${table}" is not configured for soft-delete.`)
    }
    return { column: cfg.column, flag: cfg.flag, start: cfg.start }
  }
}

export function makeWrite<D extends SQLDialect>(
  dialect: Dialect<D>,
  plugins: SumakPlugin[] = [],
  driver?: Driver,
): { db: ReturnType<typeof makeDb>; w: WriteRoot<WDB, D>; q: QueryRoot<WDB> } {
  const db = makeDb(dialect, plugins, driver)
  const ctx: WriteContext = {
    dialect,
    schema: wschema,
    compile: (node) => db.compile(node),
    executor: db,
    softDelete: softDeleteResolver(plugins),
  }
  return { db, w: writeRoot<WDB, D>(ctx), q: queryRoot<WDB>(ctx) }
}

export const dialects = {
  pg: pgDialect({ version: 17 }),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
} as const

const wide = {
  pg: makeWrite(dialects.pg as Dialect<SQLDialect>),
  mysql: makeWrite(dialects.mysql as Dialect<SQLDialect>),
  sqlite: makeWrite(dialects.sqlite as Dialect<SQLDialect>),
  mssql: makeWrite(dialects.mssql as Dialect<SQLDialect>),
}

export const roots = {
  pg: wide.pg.w,
  mysql: wide.mysql.w,
  sqlite: wide.sqlite.w,
  mssql: wide.mssql.w,
}

export const selects = {
  pg: wide.pg.q,
  mysql: wide.mysql.q,
  sqlite: wide.sqlite.q,
  mssql: wide.mssql.q,
}

export function rootsWith(plugins: SumakPlugin[]): Roots {
  const make = (dialect: Dialect<SQLDialect>) => makeWrite(dialect, plugins).w
  return {
    pg: make(dialects.pg),
    mysql: make(dialects.mysql),
    sqlite: make(dialects.sqlite),
    mssql: make(dialects.mssql),
  }
}

export const pluginRoots = {
  none: rootsWith([]),
  softDelete: rootsWith([softDelete({ tables: ["users"] })]),
  softDeleteFlag: rootsWith([softDelete({ tables: ["users"], flag: "boolean", column: "active" })]),
  softDeleteOther: rootsWith([softDelete({ tables: ["posts"] })]),
  tenant: rootsWith([multiTenant({ tables: ["users", "posts"], tenantId: 1 })]),
  audit: rootsWith([audit({ tables: ["users"] })]),
  lock: rootsWith([optimisticLock({ tables: ["users"], currentVersion: 3 })]),
}

export type Roots = Record<"pg" | "mysql" | "sqlite" | "mssql", WriteRoot<WDB, SQLDialect>>

type Expected = readonly [sql: string, params?: readonly unknown[]] | { throws: string }

/** Runs the builder on every dialect (typed as not gated) and compares the SQL, or the error it throws. */
export function expectWrite(
  build: (
    w: WriteRoot<WDB, SQLDialect>,
    q: QueryRoot<WDB>,
  ) => { toSQL(): { sql: string; params: readonly unknown[] } },
  expected: Record<keyof typeof roots, Expected>,
  rootsFor: Roots = roots,
): void {
  for (const name of Object.keys(roots) as (keyof typeof roots)[]) {
    const want = expected[name]
    const run = () => build(rootsFor[name], selects[name]).toSQL()
    if ("throws" in want) {
      expect(run, name).toThrow(want.throws)
    } else {
      const got = run()
      expect({ sql: got.sql, params: got.params }, name).toEqual({
        sql: want[0],
        params: want[1] ?? [],
      })
    }
  }
}
