import { describe, expect, expectTypeOf, it } from "vitest"

import { sql } from "../../src/query/sql.ts"
import {
  bigserial,
  boolean,
  integer,
  serial,
  text,
  timestamp,
  uuid,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { defineTable } from "../../src/schema/table.ts"
import type {
  InferInsertModel,
  InferSelectModel,
  InferUpdateModel,
} from "../../src/schema/types.ts"

describe("column factories are nullable", () => {
  it("types a bare column as nullable and optional on write", () => {
    const c = text()
    expectTypeOf(c.__select).toEqualTypeOf<string | null>()
    expectTypeOf(c.__insert).toEqualTypeOf<string | null | undefined>()
    expectTypeOf(c.__update).toEqualTypeOf<string | null | undefined>()
    expect(c._def.isNotNull).toBe(false)
  })

  it("notNull removes null and makes the insert required", () => {
    const c = text().notNull()
    expectTypeOf(c.__select).toEqualTypeOf<string>()
    expectTypeOf(c.__insert).toEqualTypeOf<string>()
    expectTypeOf(c.__update).toEqualTypeOf<string | undefined>()
    expect(c._def.isNotNull).toBe(true)
  })

  it("primaryKey removes null and keeps the insert required", () => {
    const c = uuid().primaryKey()
    expectTypeOf(c.__select).toEqualTypeOf<string>()
    expectTypeOf(c.__insert).toEqualTypeOf<string>()
    expect(c._def.isNotNull).toBe(true)
    expect(c._def.isPrimaryKey).toBe(true)
  })

  it("a default keeps the insert optional, in either order", () => {
    const a = boolean().notNull().defaultTo(true)
    const b = boolean().defaultTo(true).notNull()
    expectTypeOf(a.__select).toEqualTypeOf<boolean>()
    expectTypeOf(a.__insert).toEqualTypeOf<boolean | undefined>()
    expectTypeOf(b.__select).toEqualTypeOf<boolean>()
    expectTypeOf(b.__insert).toEqualTypeOf<boolean | undefined>()
    expectTypeOf(boolean().defaultTo(true).__select).toEqualTypeOf<boolean | null>()
  })

  it("serial and bigserial are not null and optional on insert", () => {
    expectTypeOf(serial().__select).toEqualTypeOf<number>()
    expectTypeOf(serial().__insert).toEqualTypeOf<number | undefined>()
    expectTypeOf(bigserial().__select).toEqualTypeOf<bigint>()
    expectTypeOf(bigserial().__insert).toEqualTypeOf<bigint | undefined>()
    expect(serial()._def.isNotNull).toBe(true)
    expect(bigserial()._def.isNotNull).toBe(true)
  })

  it("nullable() no longer exists", () => {
    // @ts-expect-error a factory column is already nullable
    expect(() => text().nullable).not.toThrow()
  })

  it("keeps the runtime flags the DDL reads", () => {
    expect(integer()._def.isNotNull).toBe(false)
    expect(integer().notNull()._def.isNotNull).toBe(true)
    expect(integer().primaryKey()._def.isNotNull).toBe(true)
    expect(integer().defaultTo(1)._def.isNotNull).toBe(false)
    expect(integer().defaultTo(1)._def.hasDefault).toBe(true)
  })

  it("namedEnum().column() is nullable until notNull", () => {
    const role = namedEnum("role", ["admin", "member"])
    expectTypeOf(role.column().__select).toEqualTypeOf<"admin" | "member" | null>()
    expectTypeOf(role.column().__insert).toEqualTypeOf<"admin" | "member" | null | undefined>()
    expectTypeOf(role.column().notNull().__select).toEqualTypeOf<"admin" | "member">()
    expectTypeOf(role.column().notNull().__insert).toEqualTypeOf<"admin" | "member">()
  })
})

describe("generated columns", () => {
  const area = integer().generatedAlwaysAs(sql<number>`width * height`, { stored: true })

  it("are not insertable or updatable", () => {
    expectTypeOf(area.__insert).toEqualTypeOf<never>()
    expectTypeOf(area.__update).toEqualTypeOf<never>()
    expectTypeOf(area.__select).toEqualTypeOf<number | null>()
  })

  it("are left out of the insert and update rows", () => {
    const cols = { id: serial().primaryKey(), width: integer().notNull(), area }
    type Ins = InferInsertModel<typeof cols>
    type Upd = InferUpdateModel<typeof cols>
    expectTypeOf<keyof Ins>().toEqualTypeOf<"id" | "width">()
    expectTypeOf<keyof Upd>().toEqualTypeOf<"id" | "width">()
    expectTypeOf<InferSelectModel<typeof cols>["area"]>().toEqualTypeOf<number | null>()
  })
})

describe("row models", () => {
  const users = defineTable("users", {
    id: serial().primaryKey(),
    name: text().notNull(),
    bio: text(),
    active: boolean().notNull().defaultTo(true),
    createdAt: timestamp()
      .notNull()
      .defaultTo(sql`now()`),
  })
  type Cols = (typeof users)["columns"]

  it("InferSelectModel marks only the unconstrained columns nullable", () => {
    expectTypeOf<InferSelectModel<Cols>>().toEqualTypeOf<{
      id: number
      name: string
      bio: string | null
      active: boolean
      createdAt: Date
    }>()
  })

  it("InferInsertModel requires only not-null columns without a default", () => {
    type Ins = InferInsertModel<Cols>
    expectTypeOf<Ins["name"]>().toEqualTypeOf<
      string | import("../../src/ast/typed-expression.ts").Expression<string>
    >()
    const ok: Ins = { name: "ada" }
    // @ts-expect-error name is not null and has no default
    const missing: Ins = { bio: "x" }
    expect([ok, missing]).toHaveLength(2)
    const withNull: Ins = { name: "ada", bio: null }
    expect(withNull.bio).toBeNull()
  })

  it("InferUpdateModel makes every column optional and lets a nullable one be set to null", () => {
    type Upd = InferUpdateModel<Cols>
    const empty: Upd = {}
    const clear: Upd = { bio: null }
    // @ts-expect-error a not-null column cannot be set to null
    const bad: Upd = { name: null }
    expect([empty, clear, bad]).toHaveLength(3)
  })

  it("defineSchema carries the same types", () => {
    const schema = defineSchema({ tables: { users: { id: serial(), bio: text() } } })
    expectTypeOf(schema.tables.users.bio.__select).toEqualTypeOf<string | null>()
    expectTypeOf(schema.tables.users.id.__select).toEqualTypeOf<number>()
  })
})
