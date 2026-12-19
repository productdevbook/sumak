import { describe, expect, it } from "vitest"

import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspect } from "../../src/introspect/index.ts"
import type { IntrospectedSchema } from "../../src/introspect/types.ts"

const column = { nullable: true, isPrimaryKey: false, isUnique: false }
const orders = {
  name: "orders",
  columns: [
    { ...column, name: "id", dataType: "serial", nullable: false, isPrimaryKey: true },
    { ...column, name: "order_total", dataType: "integer" },
  ],
} as never

const base: IntrospectedSchema = { dialect: "pg", tables: [orders] }
const role = {
  login: false,
  superuser: false,
  createdb: false,
  createrole: false,
  inherit: true,
  replication: false,
  bypassrls: false,
  connectionLimit: -1,
}

describe("generateSchemaCode with roles and grants", () => {
  it("writes the roles and the grants next to the tables", () => {
    const code = generateSchemaCode({
      ...base,
      roles: [
        { name: "app_user", ...role },
        { name: "report_reader", ...role, login: true, connectionLimit: 5, inherit: false },
      ],
      grants: [
        { table: "orders", role: "app_user", privileges: ["SELECT", "INSERT"] },
        {
          table: "orders",
          role: "report_reader",
          privileges: ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"],
        },
      ],
    })
    expect(code).toContain('import { defineSchema, grant, integer, role, serial } from "sumak"')
    expect(code).toContain("  roles: {")
    expect(code).toContain("    app_user: role(),")
    expect(code).toContain(
      "    report_reader: role({ login: true, inherit: false, connectionLimit: 5 }),",
    )
    expect(code).toContain('    grant(["SELECT","INSERT"], "orders").to("app_user"),')
    expect(code).toContain('    grant("ALL", "orders").to("report_reader"),')
  })

  it("writes a qualified key for a grant in another namespace", () => {
    const code = generateSchemaCode({
      ...base,
      schemas: ["billing"],
      tables: [orders, { ...(orders as object), name: "invoices", schema: "billing" } as never],
      roles: [{ name: "app_user", ...role }],
      grants: [{ table: "invoices", schema: "billing", role: "app_user", privileges: ["SELECT"] }],
    })
    expect(code).toContain('grant("SELECT", "billing.invoices").to("app_user")')
  })

  it("leaves out a policy to a role that is not in roles, and says why", () => {
    const code = generateSchemaCode({
      ...base,
      roles: [{ name: "app_user", ...role }],
      rls: { orders: "enable" },
      policies: [
        {
          name: "a",
          table: "orders",
          command: "ALL",
          permissive: true,
          roles: ["app_user"],
          using: "true",
        },
        {
          name: "b",
          table: "orders",
          command: "ALL",
          permissive: true,
          roles: ["other"],
          using: "true",
        },
        { name: "c", table: "orders", command: "ALL", permissive: true, roles: [], using: "true" },
      ],
    })
    expect(code).toContain('createPolicy("a")')
    expect(code).toContain('createPolicy("c")')
    expect(code).not.toContain('createPolicy("b")')
    expect(code).toContain(
      '// TODO: policy "b" on "orders" left out: it is to "other", which is not in roles',
    )
  })

  it("writes policies as before when no role was asked for", () => {
    const code = generateSchemaCode({
      ...base,
      rls: { orders: "enable" },
      policies: [
        {
          name: "b",
          table: "orders",
          command: "ALL",
          permissive: true,
          roles: ["other"],
          using: "true",
        },
      ],
    })
    expect(code).toContain('createPolicy("b")')
    expect(code).not.toContain("roles:")
  })
})

describe("introspect with roles", () => {
  it("is PostgreSQL only", async () => {
    const driver = { query: async () => [] } as never
    for (const dialect of ["mysql", "sqlite", "mssql"] as const) {
      await expect(introspect(driver, dialect, { roles: ["a"] })).rejects.toThrow(
        UnsupportedDialectFeatureError,
      )
    }
  })
})
