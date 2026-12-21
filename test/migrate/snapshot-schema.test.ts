import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { schemaOfSnapshot, serializeSchema, stableJson } from "../../src/migrate/snapshot.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema, isSchema, managedKinds } from "../../src/schema/define-schema.ts"
import type { AnySchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"

const mood = namedEnum("mood", ["ok", "sad"])
const schema = defineSchema({
  enums: [mood],
  tables: {
    posts: { id: integer().primaryKey(), title: text().defaultTo("x"), mood: mood.column() },
  },
})
const stored = (value: AnySchema) =>
  JSON.parse(stableJson(serializeSchema(value, pgDialect()))) as ReturnType<typeof serializeSchema>

describe("schemaOfSnapshot", () => {
  it("is a schema whose plan is the one of the schema it was made of", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const revived = schemaOfSnapshot(stored(schema))
    expect(isSchema(revived)).toBe(true)
    const sqlOf = (to: AnySchema) => planMigration(db, {}, to).steps.map((s) => s.sql)
    expect(sqlOf(revived)).toEqual(sqlOf(schema))
    expect(planMigration(db, stored(schema), revived).steps).toEqual([])
  })

  it("manages the kinds it has and those the schema of today declares", () => {
    expect([...managedKinds(schemaOfSnapshot(stored(schema)))]).toEqual(["enums"])
    const now = defineSchema({ tables: {}, views: {} })
    expect([...managedKinds(schemaOfSnapshot(stored(schema), now))].sort()).toEqual([
      "enums",
      "views",
    ])
  })
})
