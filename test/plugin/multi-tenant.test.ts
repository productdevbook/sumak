import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { RowScopeError } from "../../src/errors.ts"
import { MultiTenantPlugin } from "../../src/plugin/multi-tenant.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

describe("MultiTenantPlugin", () => {
  it("refuses a config that would filter nothing", () => {
    expect(() => new MultiTenantPlugin({ tables: [], tenantId: 1 })).toThrow(/at least one table/)
    // @ts-expect-error tables is required; plain JS callers can still omit it
    expect(() => new MultiTenantPlugin({ tenantId: 1 })).toThrow(/at least one table/)
  })

  const db = sumak({
    dialect: pgDialect(),
    plugins: [new MultiTenantPlugin({ tables: ["users", "posts"], tenantId: 42 })],
    schema: defineSchema({
      tables: {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
          tenant_id: integer().defaultTo(0),
        },
        posts: {
          id: serial().primaryKey(),
          title: text().notNull(),
          tenant_id: integer().defaultTo(0),
        },
      },
    }),
  })

  it("SELECT adds WHERE tenant_id = ?", () => {
    const q = db.selectFrom("users").select("id", "name").toSQL()
    expect(q.sql).toContain('"tenant_id"')
    expect(q.params).toContain(42)
  })

  it("SELECT with existing WHERE ANDs tenant filter", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq("Alice"))
      .toSQL()
    expect(q.sql).toContain("AND")
    expect(q.params).toContain(42)
  })

  it("UPDATE adds WHERE tenant_id = ?", () => {
    const q = db
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).toContain('"tenant_id"')
    expect(q.params).toContain(42)
  })

  it("DELETE adds WHERE tenant_id = ?", () => {
    const q = db
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).toContain('"tenant_id"')
    expect(q.params).toContain(42)
  })

  it("INSERT adds tenant_id column and value", () => {
    const q = db.insertInto("users").values({ name: "Alice" }).toSQL()
    expect(q.sql).toContain('"tenant_id"')
    expect(q.params).toContain(42)
  })

  it("works across different tables", () => {
    const q = db.selectFrom("posts").select("id", "title").toSQL()
    expect(q.params).toContain(42)
  })

  it("custom column name", () => {
    const db2 = sumak({
      dialect: pgDialect(),
      plugins: [new MultiTenantPlugin({ tables: ["users"], column: "org_id", tenantId: "abc" })],
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text().notNull(), org_id: text() },
        },
      }),
    })
    const q = db2.selectFrom("users").select("id").toSQL()
    expect(q.sql).toContain('"org_id"')
    expect(q.params).toContain("abc")
  })

  it("MERGE qualifies ON with target.tenant_id — blocks cross-tenant matches", () => {
    const q = db
      .mergeInto("users")
      .using("users", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "x" })
      .toSQL()
    // The ON predicate must now include the target tenant_id guard.
    expect(q.sql).toContain('"users"."tenant_id" = $')
    expect(q.params).toContain(42)
  })

  it("MERGE WHEN NOT MATCHED INSERT injects tenant_id column + value", () => {
    const q = db
      .mergeInto("users")
      .using("users", "s", ({ users, s }) => users.id.eq(s.id))
      .whenNotMatched()
      .insert({ name: "Alice" })
      .toSQL()
    expect(q.sql).toContain('"tenant_id"')
    expect(q.sql).toContain("INSERT")
    // tenant_id value is the configured 42 — check it's in params at least once.
    expect(q.params.filter((p) => p === 42).length).toBeGreaterThanOrEqual(2)
  })

  it("MERGE isolates source too when source is a tenant-aware table", () => {
    // Both target and source are `users`, both tenant-aware. The source is
    // filtered before matching, as a derived table, so a cross-tenant source
    // row can neither update a same-tenant target nor reach WHEN NOT MATCHED.
    const q = db
      .mergeInto("users")
      .using("users", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "x" })
      .toSQL()
    expect(q.sql).toContain('"users"."tenant_id" = $')
    expect(q.sql).toContain('USING (SELECT * FROM "users" WHERE ("users"."tenant_id" = $1)) AS "s"')
    // Both guards reference the configured tenant value (42).
    expect(q.params.filter((p) => p === 42).length).toBeGreaterThanOrEqual(2)
  })

  it("MERGE source isolation is skipped when source is not tenant-aware", () => {
    // `non_tenant` isn't registered with the plugin — no source guard.
    const db2 = sumak({
      dialect: pgDialect(),
      plugins: [new MultiTenantPlugin({ tables: ["users"], tenantId: 42 })],
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
            tenant_id: integer().defaultTo(0),
          },
          non_tenant: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
    })
    const q = db2
      .mergeInto("users")
      .using("non_tenant", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "x" })
      .toSQL()
    // Target guard present.
    expect(q.sql).toContain('"users"."tenant_id" = $')
    // No source guard — source table has no tenant_id column.
    expect(q.sql).not.toContain('"s"."tenant_id"')
  })

  it("MERGE INSERT does not double-inject if caller already set tenant_id", () => {
    const q = db
      .mergeInto("users")
      .using("users", "s", ({ users, s }) => users.id.eq(s.id))
      .whenNotMatched()
      .insert({ name: "Alice", tenant_id: 42 } as any)
      .toSQL()
    // tenant_id appears: target guard, source guard (source is also
    // tenant-aware), and once in INSERT — three total, not four (no dupe).
    const matches = q.sql.match(/"tenant_id"/g) ?? []
    expect(matches.length).toBe(3)
  })

  it("callback tenantId — changes per request", () => {
    let currentTenant = 10
    const db2 = sumak({
      dialect: pgDialect(),
      plugins: [new MultiTenantPlugin({ tables: ["users"], tenantId: () => currentTenant })],
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
            tenant_id: integer().defaultTo(0),
          },
        },
      }),
    })

    const q1 = db2.selectFrom("users").select("id").toSQL()
    expect(q1.params).toContain(10)

    currentTenant = 99
    const q2 = db2.selectFrom("users").select("id").toSQL()
    expect(q2.params).toContain(99)
  })

  it.each([undefined, null])("an id of %s refuses every statement on a listed table", (id) => {
    const schema = defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text(), tenant_id: integer().defaultTo(0) },
        plans: { id: serial().primaryKey(), name: text() },
      },
    })
    for (const tenantId of [id, () => id]) {
      const db2 = sumak({
        dialect: pgDialect(),
        plugins: [new MultiTenantPlugin({ tables: ["users"], tenantId })],
        schema,
      })
      const statements = [
        () => db2.selectFrom("users").select("id").toSQL(),
        () =>
          db2
            .selectFrom("plans")
            .leftJoin("users", ({ plans, users }) => users.id.eq(plans.id))
            .select(({ plans }) => ({ id: plans.id }))
            .toSQL(),
        () => db2.insertInto("users").values({ name: "a" }).toSQL(),
        () =>
          db2
            .update("users")
            .set({ name: "a" })
            .where(({ users }) => users.id.eq(1))
            .toSQL(),
        () =>
          db2
            .deleteFrom("users")
            .where(({ users }) => users.id.eq(1))
            .toSQL(),
        () =>
          db2
            .mergeInto("plans")
            .using("users", "s", ({ plans, s }) => plans.id.eq(s.id))
            .whenMatched()
            .delete()
            .toSQL(),
      ]
      for (const statement of statements) {
        expect(statement).toThrow(
          new RowScopeError({
            plugin: "multiTenant",
            table: "users",
            reason: `tenantId() returned ${id}`,
          }),
        )
      }
      expect(db2.selectFrom("plans").select("id").toSQL().params).toEqual([])
    }
  })
})

describe("MultiTenant MERGE idempotency flag", () => {
  it("registering the plugin twice does not duplicate the tenant guard", () => {
    const plugin = new MultiTenantPlugin({ tables: ["users"], tenantId: 42 })
    const db = sumak({
      dialect: pgDialect(),
      plugins: [plugin, new MultiTenantPlugin({ tables: ["users"], tenantId: 42 })],
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
            tenant_id: integer().defaultTo(0),
          },
          staging: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
    })
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "x" })
      .toSQL()
    // tenant_id appears only in the ON target guard (one occurrence).
    const matches = q.sql.match(/"tenant_id"/g) ?? []
    expect(matches.length).toBe(1)
  })
})

describe("MultiTenantPlugin traverses CTEs and subqueries", () => {
  const plugin = new MultiTenantPlugin({ tables: ["users"], tenantId: 42 })
  const db = sumak({
    dialect: pgDialect(),
    plugins: [plugin],
    schema: defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text(), tenant_id: integer() },
        posts: { id: serial().primaryKey(), user_id: integer(), tenant_id: integer() },
      },
    }),
  })

  it("filters tenant_id inside a CTE over a target table", () => {
    const cte = db.selectFrom("users").select("id", "name")
    const r = db.selectFrom("posts").with("active_users", cte).select("id").toSQL()
    // CTE body must filter tenant_id; without this the outer query
    // was shielded but the CTE leaked every tenant's rows.
    expect(r.sql).toMatch(
      /WITH "active_users" AS \(SELECT "id", "name" FROM "users" WHERE \("tenant_id" = \$1\)\)/,
    )
    expect(r.params).toContain(42)
  })

  it("filter is applied exactly once — not re-injected on re-walk", () => {
    const cte = db.selectFrom("users").select("id")
    const r = db.selectFrom("posts").with("u", cte).select("id").toSQL()
    // Exactly one `tenant_id = $N` predicate inside the CTE. Without
    // the MultiTenantApplied idempotency flag the walker re-applied
    // the plugin on recursion and emitted `tenant_id=$1 AND tenant_id=$2`.
    const matches = r.sql.match(/"tenant_id" = \$\d+/g) ?? []
    expect(matches).toHaveLength(1)
  })
})
