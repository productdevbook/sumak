import { describe, expect, expectTypeOf, it } from "vitest"

import { InvalidSchemaError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema, managedKinds } from "../../src/schema/define-schema.ts"
import { sequence } from "../../src/schema/sequence.ts"

const invoices = { id: serial().primaryKey(), invoiceNo: integer() }

describe("defineSchema() namespaces", () => {
  it("keeps schemas and sequences on the schema value", () => {
    const schema = defineSchema({
      schemas: ["billing"],
      sequences: { invoiceNo: sequence({ start: 1000 }) },
      tables: { "billing.invoices": invoices },
    })
    expect(schema.objects.schemas).toEqual(["billing"])
    expect(Object.keys(schema.objects.sequences)).toEqual(["invoiceNo"])
    expect(Object.isFrozen(schema.objects.schemas)).toBe(true)
  })

  it("a namespace that is not listed throws", () => {
    expect(() => defineSchema({ tables: { "billing.invoices": invoices } })).toThrow(
      InvalidSchemaError,
    )
    expect(() => defineSchema({ tables: { "billing.invoices": invoices } })).toThrow(
      'table "billing.invoices" is in namespace "billing", which is not listed in schemas',
    )
  })

  it("a key with two dots throws", () => {
    expect(() => defineSchema({ schemas: ["a"], tables: { "a.b.c": invoices } })).toThrow(
      'table key "a.b.c" has more than one dot; a key is "name" or "namespace.name"',
    )
  })

  it.each([
    ["", 'table key "" has an empty part'],
    [".a", 'table key ".a" has an empty part'],
    ["a.b.c", 'table key "a.b.c" has more than one dot'],
  ])("the table key %j throws without schemas", (key, message) => {
    expect(() => defineSchema({ tables: { [key]: invoices } })).toThrow(message)
  })

  it("a key with an empty part throws", () => {
    expect(() => defineSchema({ schemas: ["a"], tables: { "a.": invoices } })).toThrow(
      'table key "a." has an empty part',
    )
  })

  it.each([[[""]], [["a.b"]], [["a", "a"]]])("refuses schemas %j", (schemas) => {
    expect(() => defineSchema({ schemas, tables: { users: invoices } })).toThrow(InvalidSchemaError)
  })

  it("a sequence needs its namespace listed", () => {
    expect(() =>
      defineSchema({
        sequences: { "billing.invoice_no": sequence() },
        tables: { users: invoices },
      }),
    ).toThrow('sequence "billing.invoice_no" is in namespace "billing"')
  })

  it("a sequence value must come from sequence()", () => {
    expect(() =>
      defineSchema({ sequences: { n: { start: 1 } as never }, tables: { users: invoices } }),
    ).toThrow('sequence "n" must be a sequence(...) value')
  })

  it("ownedBy names a column of the schema, in the sequence's namespace", () => {
    const tables = { users: invoices, "billing.invoices": invoices }
    expect(() =>
      defineSchema({
        schemas: ["billing"],
        sequences: { "billing.n": sequence({ ownedBy: "billing.invoices.ghost" }) },
        tables,
      }),
    ).toThrow('sequence "billing.n" is owned by "billing.invoices.ghost", which is not a column')
    expect(() =>
      defineSchema({
        schemas: ["billing"],
        sequences: { n: sequence({ ownedBy: "billing.invoices.id" }) },
        tables,
      }),
    ).toThrow('sequence "n" must be in the namespace of its owner table "billing.invoices"')
    expect(() =>
      defineSchema({
        schemas: ["billing"],
        sequences: { "billing.n": sequence({ ownedBy: "billing.invoices.id" }) },
        tables,
      }),
    ).not.toThrow()
  })

  it("a column may reference a qualified table", () => {
    const schema = defineSchema({
      schemas: ["billing"],
      tables: {
        "billing.invoices": invoices,
        payments: {
          id: serial().primaryKey(),
          invoiceId: integer().references("billing.invoices", "id"),
        },
      },
    })
    expect(Object.keys(schema.tables)).toEqual(["billing.invoices", "payments"])
    expect(() =>
      defineSchema({
        tables: { payments: { id: text().references("billing.invoices" as never, "id" as never) } },
      }),
    ).toThrow('references table "billing.invoices", which is not in tables')
  })

  it("schemas and sequences are managed kinds once declared", () => {
    const bare = defineSchema({ tables: { users: invoices } })
    expect([...managedKinds(bare)]).toEqual([])
    const declared = defineSchema({ sequences: {}, schemas: [], tables: { users: invoices } })
    expect([...managedKinds(declared)].sort()).toEqual(["schemas", "sequences"])
  })

  it("the table key keeps its namespace in the type", () => {
    const schema = defineSchema({ schemas: ["billing"], tables: { "billing.invoices": invoices } })
    expectTypeOf(schema.tables).toHaveProperty("billing.invoices")
  })
})
