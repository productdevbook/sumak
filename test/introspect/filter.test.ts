import { describe, expect, it } from "vitest"

import { filterIntrospected } from "../../src/introspect/filter.ts"
import type { IntrospectedColumn, IntrospectedSchema } from "../../src/introspect/types.ts"

const column = (name: string, extra: Partial<IntrospectedColumn> = {}): IntrospectedColumn => ({
  name,
  dataType: "integer",
  nullable: true,
  isPrimaryKey: false,
  isUnique: false,
  ...extra,
})

const schema: IntrospectedSchema = {
  dialect: "pg",
  schemas: ["billing"],
  tables: [
    {
      name: "orders",
      columns: [
        column("id"),
        column("user_id", { references: { table: "other_svc_users", column: "id" } }),
        column("shared_id", { references: { table: "other_svc_shared", column: "id" } }),
      ],
      constraints: {
        checks: [{ name: "orders_id_check", expression: "id > 0" }],
        foreignKeys: [
          {
            name: "orders_pair",
            columns: ["id", "user_id"],
            references: { table: "other_svc_users", columns: ["id", "org"] },
          },
        ],
      },
    },
    { name: "other_svc_shared", columns: [column("id")] },
    { name: "other_svc_users", columns: [column("id"), column("org")] },
    { name: "invoices", schema: "billing", columns: [column("id")] },
  ],
  views: [
    { name: "other_svc_report", definition: "SELECT 1" },
    { name: "totals", definition: "SELECT 2" },
  ],
  triggers: [
    {
      name: "t",
      table: "other_svc_users",
      timing: "BEFORE",
      events: ["INSERT"],
      forEach: "ROW",
      functionName: "f",
    },
  ],
  rls: { orders: "enable", "billing.invoices": "force" },
  policies: [
    {
      name: "p",
      table: "invoices",
      schema: "billing",
      command: "ALL",
      permissive: true,
      roles: [],
    },
  ],
  grants: [
    { table: "orders", role: "app", privileges: ["SELECT"] },
    { table: "invoices", schema: "billing", role: "app", privileges: ["SELECT"] },
  ],
}

const names = (s: IntrospectedSchema): string[] => s.tables.map((t) => t.name)

describe("filterIntrospected", () => {
  it("returns the schema itself without patterns", () => {
    expect(filterIntrospected(schema, {})).toBe(schema)
  })

  it("keeps what include matches, then takes out what exclude matches", () => {
    expect(names(filterIntrospected(schema, { include: ["o*"] }))).toEqual([
      "orders",
      "other_svc_shared",
      "other_svc_users",
    ])
    expect(
      names(filterIntrospected(schema, { include: ["o*"], exclude: ["other_svc_*"] })),
    ).toEqual(["orders"])
    expect(
      names(filterIntrospected(schema, { exclude: ["other_svc_*", "!other_svc_shared"] })),
    ).toEqual(["orders", "other_svc_shared", "invoices"])
  })

  it("matches a table of another namespace by its qualified key, with what belongs to it", () => {
    const out = filterIntrospected(schema, { exclude: ["billing.*"] })
    expect(names(out)).toEqual(["orders", "other_svc_shared", "other_svc_users"])
    expect(out.rls).toEqual({ orders: "enable" })
    expect(out.policies).toEqual([])
    expect(out.grants).toEqual([{ table: "orders", role: "app", privileges: ["SELECT"] }])
    expect(names(filterIntrospected(schema, { exclude: ["invoices"] }))).toContain("invoices")
  })

  it("filters views and triggers too", () => {
    const out = filterIntrospected(schema, { exclude: ["other_svc_*"] })
    expect(out.views).toEqual([{ name: "totals", definition: "SELECT 2" }])
    expect(out.triggers).toEqual([])
  })

  it("leaves a foreign key to an excluded table out, with a warning", () => {
    const out = filterIntrospected(schema, { exclude: ["other_svc_*", "!other_svc_shared"] })
    const orders = out.tables[0]!
    expect(orders.columns.map((c) => c.references?.table)).toEqual([
      undefined,
      undefined,
      "other_svc_shared",
    ])
    expect(orders.constraints).toEqual({
      checks: [{ name: "orders_id_check", expression: "id > 0" }],
    })
    expect(out.warnings).toEqual([
      'foreign key "orders_pair" on "orders" references the excluded table "other_svc_users"; it is left out',
      'foreign key "orders_user_id_fkey" on "orders" references the excluded table "other_svc_users"; it is left out',
    ])
  })
})
