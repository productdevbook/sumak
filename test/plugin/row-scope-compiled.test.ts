import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { ForbiddenByCaslError } from "../../src/casl/where.ts"
import type { AbilityLike } from "../../src/casl/where.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import type { PgStatement } from "../../src/drivers/pg.ts"
import { RowScopeError } from "../../src/errors.ts"
import { caslAuthz, multiTenant } from "../../src/plugin/factories.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text(), tenant_id: integer().notNull().defaultTo(0) },
    orders: {
      id: serial().primaryKey(),
      user_id: integer(),
      tenant_id: integer().notNull().defaultTo(0),
    },
    plans: { id: serial().primaryKey(), name: text() },
  },
})

const dialects: Record<string, Dialect<SQLDialect>> = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
}

function tenantDb(dialect: Dialect<SQLDialect>, tenantId: unknown) {
  return sumak({
    dialect,
    schema,
    plugins: [multiTenant({ tables: ["users", "orders"], tenantId })],
  })
}

describe("a compiled query reads the tenant id at every call", () => {
  it.each(Object.keys(dialects))("same SQL, the caller's tenant in the parameters (%s)", (name) => {
    let current = 1
    const query = tenantDb(dialects[name]!, () => current)
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(placeholder("id")))
      .toCompiled<{ id: number }>()
    const first = query({ id: 5 })
    current = 2
    const second = query({ id: 5 })
    expect(first.params).toEqual([5, 1])
    expect(second.params).toEqual([5, 2])
    expect(second.sql).toBe(first.sql)
    expect(query.sql).toBe(first.sql)
  })

  it("can be built before any tenant is known", () => {
    let current: number | undefined
    const query = tenantDb(pgDialect(), () => current)
      .selectFrom("users")
      .select("id")
      .toCompiled()
    expect(query.sql).toBe('SELECT "id" FROM "users" WHERE ("tenant_id" = $1)')
    expect(() => query({})).toThrow(
      new RowScopeError({
        plugin: "multiTenant",
        table: "users",
        reason: "tenantId() returned undefined",
      }),
    )
    current = 3
    expect(query({}).params).toEqual([3])
  })

  it("binds every position: joins, inserts, updates", () => {
    let current = 1
    const db = tenantDb(pgDialect(), () => current)
    const joined = db
      .selectFrom("users")
      .rightJoin("orders", ({ users, orders }) => orders.user_id.eq(users.id))
      .select(({ orders }) => ({ id: orders.id }))
      .toCompiled()
    const inserted = db
      .insertInto("users")
      .values([{ name: "a" }, { name: "b" }])
      .toCompiled()
    const updated = db
      .update("users")
      .set({ name: "z" })
      .where(({ users }) => users.id.eq(9))
      .toCompiled()
    expect(joined({}).params).toEqual([1, 1])
    current = 2
    expect(joined({}).params).toEqual([2, 2])
    expect(inserted({}).params).toEqual(["a", 2, "b", 2])
    expect(updated({}).params).toEqual(["z", 9, 2])
  })

  it("a tenant id the statement writes itself is checked at every call", () => {
    let current = 1
    const db = tenantDb(pgDialect(), () => current)
    const inserted = db.insertInto("users").values({ name: "a", tenant_id: 1 }).toCompiled()
    const updated = db
      .update("users")
      .set({ tenant_id: 1 })
      .where(({ users }) => users.id.eq(9))
      .toCompiled()
    expect(inserted({}).params).toEqual(["a", 1])
    expect(updated({}).params).toEqual([1, 9, 1])
    current = 2
    expect(() => inserted({})).toThrow(
      "it writes tenant_id with something other than the current tenant id",
    )
    expect(() => updated({})).toThrow(
      "it writes tenant_id with something other than the current tenant id",
    )
  })

  it("a placeholder cannot supply the tenant id", () => {
    const db = tenantDb(pgDialect(), () => 1)
    expect(() =>
      db
        .insertInto("users")
        .values({ name: "a", tenant_id: placeholder("tenant") as never })
        .toCompiled(),
    ).toThrow(RowScopeError)
  })

  it("the runners send the current tenant under one statement name", async () => {
    const calls: PgStatement[] = []
    let current = 1
    const db = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [multiTenant({ tables: ["users"], tenantId: () => current })],
      driver: pgDriver({
        query(sent: string | PgStatement) {
          calls.push(sent as PgStatement)
          return Promise.resolve({ rows: [], rowCount: 0 })
        },
      }),
    })
    const query = db.selectFrom("users").select("id").toCompiled()
    await query.many({})
    current = 2
    await query.many({})
    expect(calls.map((c) => c.values)).toEqual([[1], [2]])
    expect(calls.map((c) => c.name)).toEqual([query.statementName, query.statementName])
  })

  it("a static id is bound once, as a value", () => {
    const query = tenantDb(pgDialect(), 4).selectFrom("users").select("id").toCompiled()
    expect(query({}).params).toEqual([4])
  })
})

describe("a compiled query on an ability factory compiles at every call", () => {
  const abilityOf = (define: (b: AbilityBuilder<any>) => void) => {
    const builder = new AbilityBuilder(createMongoAbility)
    define(builder)
    return builder.build()
  }
  const author = abilityOf((b) => b.can("read", "Order", { user_id: 1 }))
  const manager = abilityOf((b) => {
    b.can("read", "Order", { user_id: { $in: [2, 3] } })
    b.can("read", "Order", { tenant_id: 9 })
  })
  const make = (ability: () => AbilityLike, driver?: Driver) =>
    sumak({
      dialect: pgDialect(),
      schema,
      plugins: [caslAuthz({ ability, subjects: { orders: "Order" } })],
      ...(driver ? { driver } : {}),
    })
  const build = (db: ReturnType<typeof make>) =>
    db
      .selectFrom("orders")
      .select("id")
      .where(({ orders }) => orders.id.eq(placeholder("id")))
      .toCompiled<{ id: number }>()

  it("two abilities give two predicates", () => {
    let current = author
    const query = build(make(() => current))
    expect(query({ id: 5 })).toEqual({
      sql: 'SELECT "id" FROM "orders" WHERE (("id" = $1) AND ("user_id" = $2))',
      params: [5, 1],
    })
    current = manager
    const expected = {
      sql: 'SELECT "id" FROM "orders" WHERE (("id" = $1) AND (("tenant_id" = $2) OR ("user_id" IN ($3, $4))))',
      params: [5, 9, 2, 3],
    }
    expect(query({ id: 5 })).toEqual(expected)
    expect(query.sql).toBe(expected.sql)
  })

  it("can be built before any ability is known, and forbids at the call", () => {
    let current: ReturnType<typeof abilityOf> | undefined
    const query = build(
      make(() => {
        if (!current) throw new Error("no ability in context")
        return current
      }),
    )
    expect(() => query({ id: 5 })).toThrow("no ability in context")
    current = abilityOf(() => {})
    expect(() => query({ id: 5 })).toThrow(ForbiddenByCaslError)
    current = author
    expect(query({ id: 5 }).params).toEqual([5, 1])
  })

  it("is not sent as a named statement, whose text must not change", async () => {
    const calls: (string | PgStatement)[] = []
    const driver = pgDriver({
      query(sent: string | PgStatement) {
        calls.push(sent)
        return Promise.resolve({ rows: [], rowCount: 0 })
      },
    })
    await build(make(() => author, driver)).many({ id: 5 })
    expect(typeof calls[0]).toBe("string")
  })

  it("binds a tenant id beside it", () => {
    let current = author
    let tenant = 1
    const db = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [
        caslAuthz({ ability: () => current, subjects: { orders: "Order" } }),
        multiTenant({ tables: ["orders"], tenantId: () => tenant }),
      ],
    })
    const query = db.selectFrom("orders").select("id").toCompiled()
    expect(query({}).params).toEqual([1, 1])
    current = manager
    tenant = 4
    expect(query({}).params).toEqual([9, 2, 3, 4])
  })

  it("a static ability compiles once", () => {
    let reads = 0
    const counted: AbilityLike = {
      rulesFor: (action, subject) => {
        reads++
        return author.rulesFor(action, subject)
      },
    }
    const query = build(
      sumak({
        dialect: pgDialect(),
        schema,
        plugins: [caslAuthz({ ability: counted, subjects: { orders: "Order" } })],
      }),
    )
    query({ id: 1 })
    query({ id: 2 })
    expect(reads).toBe(1)
  })
})
