import { describe, expect, expectTypeOf, it } from "vitest"

import { sql } from "../../src/query/sql.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { grant, role } from "../../src/schema/role.ts"

const tables = { orders: { id: serial().primaryKey() } }

describe("a policy names the roles of its schema", () => {
  const schema = defineSchema({
    roles: { app_user: role(), reader: role({ login: true }) },
    grants: [grant("SELECT", "orders").to("app_user")],
    tables,
  }).rls({ orders: "enable" })

  it("accepts a listed role and the keywords of CREATE POLICY", () => {
    schema.policies(({ createPolicy }) => [
      createPolicy("a")
        .on("orders")
        .to("app_user", "reader")
        .using(sql`true`)
        .build(),
      createPolicy("b").on("orders").to("public", "current_user", "session_user").build(),
      createPolicy("c").on("orders").to("PUBLIC").build(),
    ])
  })

  it("an unknown role is a type error", () => {
    const refused = () =>
      schema.policies(({ createPolicy }) => [
        // @ts-expect-error "nobody" is not a role of this schema
        createPolicy("a").on("orders").to("nobody").build(),
      ])
    expect(refused).toThrow("not listed in roles")
  })

  it("carries the role keys in the schema type", () => {
    type Roles = typeof schema extends import("../../src/schema/define-schema.ts").Schema<
      any,
      any,
      any,
      infer R
    >
      ? R
      : never
    expectTypeOf<keyof Roles>().toEqualTypeOf<"app_user" | "reader">()
  })
})

describe("a schema without roles", () => {
  it("takes any role name", () => {
    defineSchema({ tables })
      .rls({ orders: "enable" })
      .policies(({ createPolicy }) => [createPolicy("a").on("orders").to("anything").build()])
  })
})
