import { describe, expect, it } from "vitest"

import { serial, text } from "../../src/schema/column.ts"
import { defineSchema, managedKinds } from "../../src/schema/define-schema.ts"
import type { Schema } from "../../src/schema/define-schema.ts"

const tables = { mk_users: { id: serial().primaryKey(), name: text() } }

describe("managedKinds", () => {
  it("is empty for a schema that only has tables", () => {
    expect([...managedKinds(defineSchema({ tables }))]).toEqual([])
  })

  it("counts a kind that was given, even as an empty value", () => {
    const kinds = managedKinds(
      defineSchema({ tables, views: {}, functions: [], triggers: [], enums: [], policies: [] }),
    )
    expect([...kinds].sort()).toEqual(["enums", "functions", "policies", "triggers", "views"])
  })

  it("does not count a kind that was left out", () => {
    const kinds = managedKinds(defineSchema({ tables, rls: { mk_users: "force" } }))
    expect([...kinds]).toEqual(["rls"])
  })

  it("falls back to the non-empty kinds for a schema value defineSchema did not make", () => {
    const made = defineSchema({ tables, enums: { mk_role: ["a"] }, views: {} })
    const copy = { ...made } as Schema
    expect([...managedKinds(copy)]).toEqual(["enums"])
  })
})
