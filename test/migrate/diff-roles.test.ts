import { describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { DestructiveMigrationError, diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { Privilege } from "../../src/schema/role.ts"
import { grant, role } from "../../src/schema/role.ts"
import { sumak } from "../../src/sumak.ts"

type Roles = Record<string, ReturnType<typeof role>>
type Grants = ReturnType<ReturnType<typeof grant>["to"]>[]

const tables = {
  orders: {
    id: serial().primaryKey(),
    orderTotal: integer(),
    customerName: text().name("customer"),
  },
  "billing.invoices": { id: serial().primaryKey(), invoiceNo: integer() },
}

const make = (roles: Roles, grants: Grants = [], policy = false) => {
  const schema = defineSchema({
    casing: "snake_case",
    schemas: ["billing"],
    roles,
    grants,
    tables,
  })
  if (!policy) return schema
  return schema.rls({ orders: "enable" }).policies(({ createPolicy }) => [
    createPolicy("own")
      .on("orders")
      .to("app_user")
      .using(sql`true`)
      .build(),
  ])
}

const db = sumak({ dialect: pgDialect(), schema: make({}) })
const steps = (before: unknown, after: unknown, options = {}) =>
  planMigration(db, before as never, after as never, options).steps.map((s) => s.sql)

const app = { app_user: role({ login: false }) }
const both = { ...app, reader: role({ login: true, connectionLimit: 5 }) }

describe("roles in the plan", () => {
  it("creates roles first, then the tables, the grants, and the policies that name the roles", () => {
    const after = make(both, [grant(["SELECT", "INSERT"], "orders").to("app_user")], true)
    expect(steps({}, after)).toEqual([
      'CREATE ROLE "app_user" WITH NOLOGIN',
      'CREATE ROLE "reader" WITH LOGIN CONNECTION LIMIT 5',
      'CREATE SCHEMA "billing"',
      'CREATE TABLE "orders" ("id" serial PRIMARY KEY NOT NULL, "order_total" integer, "customer" text)',
      'CREATE TABLE "billing"."invoices" ("id" serial PRIMARY KEY NOT NULL, "invoice_no" integer)',
      'GRANT SELECT, INSERT ON TABLE "orders" TO "app_user"',
      'ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY',
      'CREATE POLICY "own" ON "orders" TO "app_user" USING (true)',
    ])
  })

  it("a changed attribute is ALTER ROLE with only what changed, and is not gated", () => {
    const plan = planMigration(
      db,
      make({ app_user: role({ login: false }) }),
      make({ app_user: role({ login: true, createdb: true }) }),
    )
    expect(plan.steps.map((s) => s.sql)).toEqual(['ALTER ROLE "app_user" WITH CREATEDB LOGIN'])
    expect(plan.hasDestructiveSteps).toBe(false)
  })

  it("compares resolved attributes: the defaults written out are no change", () => {
    expect(
      diffSchemas(
        make({ app_user: role() }),
        make({ app_user: role({ login: false, inherit: true, connectionLimit: -1 }) }),
      ),
    ).toEqual([])
  })

  it("dropping a role is destructive, after its grants are revoked and its policies dropped", () => {
    const before = make(
      both,
      [grant("SELECT", "orders").to("app_user"), grant("SELECT", "orders").to("reader")],
      true,
    )
    const after = defineSchema({ casing: "snake_case", schemas: ["billing"], tables })
    expect(() => planMigration(db, before, after)).toThrow(DestructiveMigrationError)
    expect(() => planMigration(db, before, after)).toThrow("DROP ROLE app_user")
    const plan = planMigration(db, before, after, { allowDestructive: true })
    expect(plan.hasDestructiveSteps).toBe(true)
    const out = plan.steps.map((s) => s.sql)
    expect(out.slice(0, 2)).toEqual([
      'REVOKE SELECT ON TABLE "orders" FROM "app_user"',
      'REVOKE SELECT ON TABLE "orders" FROM "reader"',
    ])
    expect(out.at(-2)).toBe('DROP ROLE IF EXISTS "reader"')
    expect(out.at(-1)).toBe('DROP ROLE IF EXISTS "app_user"')
    expect(out.indexOf('DROP POLICY IF EXISTS "own" ON "orders"')).toBe(2)
  })

  it("allowDestructive ignore keeps the role", () => {
    const before = make(app)
    const after = defineSchema({ casing: "snake_case", schemas: ["billing"], tables })
    expect(steps(before, after, { allowDestructive: "ignore" })).toEqual([])
  })
})

describe("grants in the plan", () => {
  it("removing a grant is REVOKE and is not gated", () => {
    const before = make(both, [
      grant(["SELECT", "INSERT"], "orders").to("app_user"),
      grant("SELECT", "billing.invoices").to("reader"),
    ])
    const after = make(both, [grant("SELECT", "orders").to("app_user")])
    const plan = planMigration(db, before, after)
    expect(plan.hasDestructiveSteps).toBe(false)
    expect(plan.steps.map((s) => s.sql)).toEqual([
      'REVOKE INSERT ON TABLE "orders" FROM "app_user"',
      'REVOKE SELECT ON TABLE "billing"."invoices" FROM "reader"',
    ])
  })

  it("adding a privilege grants only that privilege", () => {
    const before = make(app, [grant("SELECT", "orders").to("app_user")])
    const after = make(app, [grant(["UPDATE", "SELECT"], "orders").to("app_user")])
    expect(steps(before, after)).toEqual(['GRANT UPDATE ON TABLE "orders" TO "app_user"'])
  })

  it("ALL is every table privilege, written as ALL and compared as the set", () => {
    const every: Privilege[] = [
      "SELECT",
      "INSERT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "REFERENCES",
      "TRIGGER",
    ]
    const all = make(app, [grant("ALL", "orders").to("app_user")])
    const listed = make(app, [grant(every, "orders").to("app_user")])
    expect(steps(make(app), all)).toEqual(['GRANT ALL ON TABLE "orders" TO "app_user"'])
    expect(diffSchemas(all, listed)).toEqual([])
    expect(steps(all, make(app))).toEqual(['REVOKE ALL ON TABLE "orders" FROM "app_user"'])
  })

  it("several grants of one role on one table are one statement", () => {
    const after = make(app, [
      grant("SELECT", "orders").to("app_user"),
      grant("DELETE", "orders").to("app_user"),
    ])
    expect(steps(make(app), after)).toEqual([
      'GRANT SELECT, DELETE ON TABLE "orders" TO "app_user"',
    ])
  })

  it("a grant on a table that is dropped in the same plan is not revoked", () => {
    const before = make(app, [grant("SELECT", "billing.invoices").to("app_user")])
    const after = defineSchema({
      casing: "snake_case",
      schemas: ["billing"],
      roles: app,
      tables: { orders: tables.orders },
    })
    expect(steps(before, after, { allowDestructive: true })).toEqual([
      'DROP TABLE IF EXISTS "billing"."invoices"',
    ])
  })

  it("a grant follows a renamed table", () => {
    const before = defineSchema({
      roles: app,
      grants: [grant("SELECT", "old_orders").to("app_user")],
      tables: { old_orders: { id: serial().primaryKey() } },
    })
    const after = defineSchema({
      roles: app,
      grants: [grant("SELECT", "orders").to("app_user")],
      tables: { orders: { id: serial().primaryKey() } },
    })
    expect(steps(before, after, { renames: { tables: { old_orders: "orders" } } })).toEqual([
      'ALTER TABLE "old_orders" RENAME TO "orders"',
    ])
  })

  it("generateDDL prints the roles first and the grants last", () => {
    const schema = make(app, [grant("SELECT", "orders").to("app_user")])
    const out = generateDDL(sumak({ dialect: pgDialect(), schema })).map((q) => q.sql)
    expect(out[0]).toBe('CREATE ROLE "app_user" WITH NOLOGIN')
    expect(out.at(-1)).toBe('GRANT SELECT ON TABLE "orders" TO "app_user"')
  })
})

describe("roles and grants outside PostgreSQL", () => {
  const schema = defineSchema({
    roles: app,
    grants: [grant("SELECT", "orders").to("app_user")],
    tables: { orders: tables.orders },
  })
  it.each([
    ["mysql", mysqlDialect()],
    ["sqlite", sqliteDialect()],
  ] as const)("%s throws UnsupportedDialectFeatureError", (name, dialect) => {
    const other = sumak({ dialect, schema: defineSchema({ tables: { orders: tables.orders } }) })
    expect(() => planMigration(other, {}, schema)).toThrow(UnsupportedDialectFeatureError)
    expect(() => planMigration(other, {}, schema)).toThrow(
      `roles and grants in a schema definition is not supported in ${name}`,
    )
    expect(() =>
      generateDDL({ ...other, definition: schema, dialectName: () => name } as never),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})
