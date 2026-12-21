import { describe, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { serial, text } from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
  }),
})

type Found = { rowCount: number; sql: string }

describe(".one() options", () => {
  it("takes signal and error on a select", () => {
    expectTypeOf(db.selectFrom("users").one).parameter(0).toEqualTypeOf<
      | {
          signal?: AbortSignal
          timeoutMs?: number
          label?: string
          error?: (found: Found) => unknown
        }
      | undefined
    >()
  })

  it("takes error on a write with returning, and on compiled queries", () => {
    const update = db
      .update("users")
      .set({ name: "x" })
      .where(({ users }) => users.id.eq(1))
      .returning("id")
    expectTypeOf(update.one).parameter(0).toEqualTypeOf<
      | {
          signal?: AbortSignal
          timeoutMs?: number
          label?: string
          error?: (found: Found) => unknown
        }
      | undefined
    >()
    const compiled = db.selectFrom("users").select("id").toCompiled<{}>()
    expectTypeOf(compiled.one).parameter(1).toEqualTypeOf<
      | {
          signal?: AbortSignal
          timeoutMs?: number
          label?: string
          error?: (found: Found) => unknown
        }
      | undefined
    >()
  })

  it("is not on first()", () => {
    expectTypeOf(db.selectFrom("users").first)
      .parameter(0)
      .toEqualTypeOf<{ signal?: AbortSignal; timeoutMs?: number; label?: string } | undefined>()
  })
})
