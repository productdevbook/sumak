import { describe, expect, it } from "vitest"

import { generateSchemaCode } from "../../src/introspect/generate.ts"
import type { IntrospectedColumn, IntrospectedSchema } from "../../src/introspect/types.ts"

const col = (
  c: Partial<IntrospectedColumn> & { name: string; dataType: string },
): IntrospectedColumn => ({
  nullable: true,
  isPrimaryKey: false,
  isUnique: false,
  ...c,
})

const schemaOf = (columns: IntrospectedColumn[]): IntrospectedSchema => ({
  dialect: "pg",
  tables: [
    {
      name: "t",
      columns: [
        col({ name: "id", dataType: "serial", nullable: false, isPrimaryKey: true }),
        ...columns,
      ],
    },
  ],
})

describe("generateSchemaCode on PostgreSQL types", () => {
  it("emits .array() with the dimensions, after .notNull() on a NOT NULL column", () => {
    const code = generateSchemaCode(
      schemaOf([
        col({ name: "a", dataType: "text", arrayDims: 1 }),
        col({ name: "b", dataType: "integer", arrayDims: 2, nullable: false }),
        col({ name: "c", dataType: "text", arrayDims: 1, isUnique: true }),
      ]),
    )
    expect(code).toContain("a: text().array(),")
    expect(code).toContain("b: integer().notNull().array(2),")
    expect(code).toContain("c: text().array().unique(),")
  })

  it("emits the arguments of a type and imports the PostgreSQL factories from sumak/pg", () => {
    const code = generateSchemaCode(
      schemaOf([
        col({ name: "embedding", dataType: "vector", typeArgs: [1536] }),
        col({ name: "addr", dataType: "inet" }),
      ]),
    )
    expect(code).toContain('import { serial } from "sumak"')
    expect(code).toContain('import { inet, vector } from "sumak/pg"')
    expect(code).toContain("embedding: vector(1536),")
    expect(code).toContain("addr: inet(),")
  })

  it("declares a custom type once under a name that clashes with nothing", () => {
    const code = generateSchemaCode(
      schemaOf([
        col({ name: "a", dataType: "my-type", customType: "my-type" }),
        col({ name: "b", dataType: "my_type", customType: "my_type" }),
        col({ name: "c", dataType: "my-type", customType: "my-type", arrayDims: 1 }),
        col({ name: "d", dataType: "text_", customType: "text" }),
      ]),
    )
    expect(code).toContain('import { customType, serial } from "sumak"')
    expect(code).toContain(
      'const my_type = customType<{ data: string }>({ dataType: { pg: "my-type" } })',
    )
    expect(code).toContain(
      'const my_type_ = customType<{ data: string }>({ dataType: { pg: "my_type" } })',
    )
    expect(code).toContain(
      'const text_ = customType<{ data: string }>({ dataType: { pg: "text" } })',
    )
    expect(code.match(/const my_type = /g)).toHaveLength(1)
    expect(code).toContain("a: my_type(),")
    expect(code).toContain("b: my_type_(),")
    expect(code).toContain("c: my_type().array(),")
    expect(code).toContain("d: text_(),")
    expect(code.indexOf("const my_type")).toBeLessThan(code.indexOf("export const"))
  })
})
