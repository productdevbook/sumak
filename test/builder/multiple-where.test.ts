import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        age: integer(),
      },
    },
  }),
})

describe("Multiple .where() with implicit AND", () => {
  describe("SelectBuilder", () => {
    it("single where works as before", () => {
      const q = db
        .selectFrom("users")
        .where(({ users }) => users.id.eq(1))
        .build()
      expect(q.where).toBeDefined()
      expect(q.where!.type).toBe("binary_op")
    })

    it("two where() calls produce AND", () => {
      const q = db
        .selectFrom("users")
        .where(({ users }) => users.id.eq(1))
        .where(({ users }) => users.age.gt(18))
        .build()
      expect(q.where!.type).toBe("binary_op")
      const w = q.where as any
      expect(w.op).toBe("AND")
      expect(w.left.op).toBe("=")
      expect(w.right.op).toBe(">")
    })

    it("three where() calls chain ANDs", () => {
      const q = db
        .selectFrom("users")
        .where(({ users }) => users.id.eq(1))
        .where(({ users }) => users.age.gt(18))
        .where(({ users }) => users.age.lt(65))
        .build()
      const w = q.where as any
      expect(w.op).toBe("AND")
      // (id = 1 AND age > 18) AND age < 65
      expect(w.left.op).toBe("AND")
      expect(w.right.op).toBe("<")
    })

    it("multiple .where() calls produce AND", () => {
      const q = db
        .selectFrom("users")
        .select("id", "name")
        .where(({ users }) => users.id.eq(1))
        .where(({ users }) => users.age.gt(18))
        .toSQL()
      expect(q.sql).toContain("AND")
    })
  })

  describe("UpdateBuilder", () => {
    it("multiple where() calls produce AND", () => {
      const q = db
        .update("users")
        .set({ name: "Alice" })
        .where(({ users }) => users.id.eq(1))
        .where(({ users }) => users.age.gt(18))
        .build()
      const w = q.where as any
      expect(w.op).toBe("AND")
    })

    it("multiple .where() calls produce AND in SQL", () => {
      const q = db
        .update("users")
        .set({ name: "Alice" })
        .where(({ users }) => users.id.eq(1))
        .where(({ users }) => users.age.gt(18))
        .toSQL()
      expect(q.sql).toContain("AND")
    })
  })

  describe("DeleteBuilder", () => {
    it("multiple where() calls produce AND", () => {
      const q = db
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .where(({ users }) => users.age.gt(18))
        .build()
      const w = q.where as any
      expect(w.op).toBe("AND")
    })

    it("multiple .where() calls produce AND in SQL", () => {
      const q = db
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .where(({ users }) => users.age.gt(18))
        .toSQL()
      expect(q.sql).toContain("AND")
    })
  })
})
