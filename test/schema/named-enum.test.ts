import { describe, expect, expectTypeOf, it } from "vitest"

import { compileDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { Schema } from "../../src/schema/define-schema.ts"
import type { InferSelectModel } from "../../src/schema/index.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const userRole = namedEnum("user_role", ["admin", "member"])

function createSql(schema: Schema): string[] {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
  return diffSchemas({}, schema).map((n) => compileDDL(db, n).sql)
}

describe("namedEnum", () => {
  it("returns a frozen object with name, values and column()", () => {
    expect(Object.isFrozen(userRole)).toBe(true)
    expect(Object.isFrozen(userRole.values)).toBe(true)
    expect(userRole.name).toBe("user_role")
    expect(userRole.values).toEqual(["admin", "member"])
    expect(userRole.column()._def.dataType).toBe("user_role")
  })

  it("rejects duplicate values and unsafe names", () => {
    expect(() => namedEnum("r", ["a", "a"])).toThrow(/duplicate/)
    expect(() => namedEnum('x"; DROP', ["a"])).toThrow(/invalid name/)
    expect(() => namedEnum("a.b.c", ["a"])).toThrow(/invalid name/)
  })

  it("infers the value union on select and insert", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        enums: [userRole],
        tables: { users: { id: serial(), role: userRole.column().notNull() } },
      }),
    })
    expectTypeOf(userRole.values).toEqualTypeOf<readonly ["admin", "member"]>()
    type Row = InferSelectModel<{ role: ReturnType<ReturnType<typeof userRole.column>["notNull"]> }>
    expectTypeOf<Row["role"]>().toEqualTypeOf<"admin" | "member">()
    expectTypeOf(userRole.column().notNull().__insert).toEqualTypeOf<"admin" | "member">()
    expectTypeOf(userRole.column().__select).toEqualTypeOf<"admin" | "member" | null>()
    db.insertInto("users").values({ role: "admin" })
    // @ts-expect-error not a member of the enum
    db.insertInto("users").values({ role: "owner" })
  })
})

describe("defineSchema with namedEnum", () => {
  it("accepts an array of named enums and prints CREATE TYPE before the table", () => {
    const s = defineSchema({
      enums: [userRole],
      tables: { users: { id: serial().primaryKey(), role: userRole.column().notNull() } },
    })
    expect(s.objects.enums["user_role"]).toEqual(["admin", "member"])
    expect(createSql(s)).toEqual([
      `CREATE TYPE "user_role" AS ENUM ('admin', 'member')`,
      `CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "role" user_role NOT NULL)`,
    ])
  })

  it("keeps the record form working", () => {
    const s = defineSchema({
      enums: { user_role: ["admin", "member"] },
      tables: { users: { role: userRole.column() } },
    })
    expect(s.objects.enums["user_role"]).toEqual(["admin", "member"])
  })

  it("throws naming the column and the enum when the enum is not listed", () => {
    expect(() =>
      defineSchema({ tables: { users: { id: serial(), role: userRole.column() } } }),
    ).toThrow(/column "users\.role" uses enum "user_role" which is not listed in enums/)
  })

  it("checks columns of defineTable definitions too", () => {
    const users = defineTable("users", { role: userRole.column() })
    expect(() => defineSchema({ tables: { users } })).toThrow(/users\.role/)
    expect(() => defineSchema({ tables: { users }, enums: [userRole] })).not.toThrow()
  })

  it("rejects an enum listed twice", () => {
    expect(() => defineSchema({ tables: {}, enums: [userRole, userRole] })).toThrow(/listed twice/)
  })

  it("quotes a mixed-case name in CREATE TYPE and in the column type", () => {
    const e = namedEnum("UserRole", ["a"])
    const s = defineSchema({ enums: [e], tables: { users: { role: e.column() } } })
    expect(createSql(s)).toEqual([
      `CREATE TYPE "UserRole" AS ENUM ('a')`,
      `CREATE TABLE "users" ("role" "UserRole")`,
    ])
  })

  it("handles a schema-qualified name", () => {
    const e = namedEnum("app.user_role", ["a"])
    const s = defineSchema({ enums: [e], tables: { users: { role: e.column() } } })
    expect(createSql(s)).toEqual([
      `CREATE TYPE "app"."user_role" AS ENUM ('a')`,
      `CREATE TABLE "users" ("role" "app"."user_role")`,
    ])
  })

  it("refuses to drop a qualified enum a column still uses", () => {
    const e = namedEnum("app.user_role", ["a"])
    const before = defineSchema({ enums: [e], tables: {} })
    const after = { users: { role: e.column() } }
    expect(() => diffSchemas(before, after)).toThrow(/still uses it/)
  })
})
