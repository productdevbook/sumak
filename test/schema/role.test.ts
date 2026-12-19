import { describe, expect, it } from "vitest"

import { InvalidSchemaError } from "../../src/errors.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema, managedKinds } from "../../src/schema/define-schema.ts"
import { expandPrivileges, grant, resolveRole, role, sameRole } from "../../src/schema/role.ts"

const orders = {
  id: serial().primaryKey(),
  orderTotal: integer(),
  customerName: text().name("customer"),
}

describe("role()", () => {
  it("keeps the options it was given", () => {
    const r = role({ login: false, connectionLimit: 5 })
    expect(r).toEqual({ __brand: "sumak.role", login: false, connectionLimit: 5 })
    expect(Object.isFrozen(r)).toBe(true)
  })

  it("has no password option", () => {
    expect(() => role({ password: "x" } as never)).toThrow(InvalidSchemaError)
    expect(() => role({ password: "x" } as never)).toThrow("there is no password option")
  })

  it("refuses an unknown option and a bad value", () => {
    expect(() => role({ admin: true } as never)).toThrow('unknown option "admin"')
    expect(() => role({ login: "yes" } as never)).toThrow("login must be a boolean")
    expect(() => role({ connectionLimit: -2 })).toThrow("connectionLimit must be an integer")
    expect(() => role({ connectionLimit: 1.5 })).toThrow("connectionLimit must be an integer")
  })

  it("compares the options as PostgreSQL stores them", () => {
    expect(resolveRole({})).toEqual({
      login: false,
      superuser: false,
      createdb: false,
      createrole: false,
      inherit: true,
      replication: false,
      bypassrls: false,
      connectionLimit: -1,
    })
    expect(sameRole(role({}), role({ login: false, inherit: true, connectionLimit: -1 }))).toBe(
      true,
    )
    expect(sameRole(role({}), role({ login: true }))).toBe(false)
  })
})

describe("grant()", () => {
  it("names privileges, a table and a role", () => {
    const g = grant(["SELECT", "INSERT"], "orders").to("app_user")
    expect(g).toEqual({
      __brand: "sumak.grant",
      privileges: ["SELECT", "INSERT"],
      table: "orders",
      role: "app_user",
    })
  })

  it("expands ALL to every table privilege, in the canonical order", () => {
    expect(expandPrivileges(["ALL"])).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "REFERENCES",
      "TRIGGER",
    ])
    expect(expandPrivileges(["UPDATE", "SELECT", "SELECT"])).toEqual(["SELECT", "UPDATE"])
  })

  it("refuses an unknown privilege and an empty list", () => {
    expect(() => grant("USAGE" as never, "orders")).toThrow('"USAGE" is not a table privilege')
    expect(() => grant([], "orders")).toThrow("name at least one privilege")
    expect(() => grant("SELECT", "orders").to("")).toThrow("takes the key of a role")
  })
})

describe("defineSchema() roles and grants", () => {
  const make = () =>
    defineSchema({
      casing: "snake_case",
      roles: { app_user: role({ login: false }), reader: role() },
      grants: [grant("SELECT", "orders").to("app_user")],
      tables: { orders },
    })

  it("keeps them on the schema value and manages their kinds", () => {
    const schema = make()
    expect(Object.keys(schema.objects.roles)).toEqual(["app_user", "reader"])
    expect(schema.objects.grants).toHaveLength(1)
    expect(Object.isFrozen(schema.objects.roles)).toBe(true)
    expect(managedKinds(schema).has("roles")).toBe(true)
    expect(managedKinds(schema).has("grants")).toBe(true)
    expect(managedKinds(defineSchema({ tables: { orders } })).has("roles")).toBe(false)
  })

  it("a grant to a role that is not listed throws", () => {
    expect(() =>
      defineSchema({
        roles: { reader: role() },
        grants: [grant("SELECT", "orders").to("app_user")],
        tables: { orders },
      }),
    ).toThrow('grant on "orders" is to role "app_user", which is not listed in roles')
  })

  it("a grant on a table that is not in tables throws", () => {
    expect(() =>
      defineSchema({
        roles: { app_user: role() },
        grants: [grant("SELECT", "invoices").to("app_user")],
        tables: { orders },
      }),
    ).toThrow('grant to "app_user" is on table "invoices", which is not in tables')
  })

  it("a role must come from role() and a grant from grant()", () => {
    expect(() => defineSchema({ roles: { a: {} as never }, tables: { orders } })).toThrow(
      'role "a" must be a role(...) value',
    )
    expect(() =>
      defineSchema({ roles: { a: role() }, grants: [{} as never], tables: { orders } }),
    ).toThrow("grants must be grant(privileges, table).to(role) values")
  })

  it("a policy to a role that is not listed throws, the keywords of CREATE POLICY do not", () => {
    const schema = make().rls({ orders: "enable" })
    expect(() =>
      schema.policies(({ createPolicy }) => [
        createPolicy("p")
          .on("orders")
          .to("nobody" as never)
          .using(sql`true`)
          .build(),
      ]),
    ).toThrow('policy "p" is to role "nobody", which is not listed in roles')
    const ok = schema.policies(({ createPolicy }) => [
      createPolicy("p")
        .on("orders")
        .to("app_user", "public", "CURRENT_USER")
        .using(sql`true`)
        .build(),
    ])
    expect(ok.objects.policies[0]?.roles).toEqual(["app_user", "public", "CURRENT_USER"])
  })

  it("a schema without roles takes any role name in a policy", () => {
    const schema = defineSchema({ tables: { orders } })
      .rls({ orders: "enable" })
      .policies(({ createPolicy }) => [
        createPolicy("p")
          .on("orders")
          .to("whoever")
          .using(sql`true`)
          .build(),
      ])
    expect(schema.objects.policies).toHaveLength(1)
  })
})
