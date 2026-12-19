import { describe, expect, it } from "vitest"

import { generateSchemaCode } from "../../src/introspect/generate.ts"
import type { IntrospectedColumn, IntrospectedSchema } from "../../src/introspect/types.ts"

const col = (name: string, dataType: string, extra: Partial<IntrospectedColumn> = {}) => ({
  name,
  dataType,
  nullable: true,
  isPrimaryKey: false,
  isUnique: false,
  ...extra,
})
const pk = col("id", "serial", { nullable: false, isPrimaryKey: true })

const live = (...columns: IntrospectedColumn[]): IntrospectedSchema => ({
  dialect: "pg",
  tables: [{ name: "order_items", columns: [pk, ...columns] }],
})

describe("generateSchemaCode() casing", () => {
  it("emits casing: snake_case and camelCase keys when every column fits", () => {
    const code = generateSchemaCode(
      live(col("order_id", "integer"), col("created_at", "timestamp")),
    )
    expect(code).toContain('casing: "snake_case"')
    expect(code).toContain("orderId: integer()")
    expect(code).toContain("createdAt: timestamp()")
    expect(code).not.toContain(".name(")
  })

  it("keeps the names when one column does not round trip", () => {
    const code = generateSchemaCode(live(col("order_id", "integer"), col("Mixed", "text")))
    expect(code).not.toContain("casing")
    expect(code).toContain("order_id: integer()")
  })

  it("emits no casing when no column differs from its camel form", () => {
    const code = generateSchemaCode(live(col("name", "text")))
    expect(code).not.toContain("casing")
  })

  it('"snake_case" forces it and names the columns that do not fit', () => {
    const code = generateSchemaCode(live(col("order_id", "integer"), col("Mixed", "text")), {
      casing: "snake_case",
    })
    expect(code).toContain('casing: "snake_case"')
    expect(code).toContain('.name("Mixed")')
  })

  it('"none" keeps every name', () => {
    const code = generateSchemaCode(live(col("order_id", "integer")), { casing: "none" })
    expect(code).not.toContain("casing")
    expect(code).toContain("order_id: integer()")
  })
})
