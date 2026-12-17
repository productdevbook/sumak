import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { column, scalar, val } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      employees: {
        id: serial().primaryKey(),
        name: text().notNull(),
        managerId: integer(),
      },
    },
  }),
})

describe("Self-join with alias", () => {
  it("innerJoin with an alias for self-join", () => {
    const q = db
      .selectFrom("employees")
      .innerJoin("employees", "mgr", ({ employees, mgr }) => employees.managerId.eq(mgr.id))
      .selectAll("employees")
      .toSQL()
    expect(q.sql).toContain("INNER JOIN")
    expect(q.sql).toContain('"employees"')
    expect(q.sql).toContain('AS "mgr"')
    expect(q.sql).toContain('"employees"."managerId"')
    expect(q.sql).toContain('"mgr"."id"')
  })

  it("leftJoin with an alias for optional self-join", () => {
    const q = db
      .selectFrom("employees")
      .leftJoin("employees", "mgr", ({ employees, mgr }) => employees.managerId.eq(mgr.id))
      .selectAll("employees")
      .toSQL()
    expect(q.sql).toContain("LEFT JOIN")
    expect(q.sql).toContain('AS "mgr"')
  })
})

describe("scalar — scalar subquery in expressions", () => {
  it("SET col = (SELECT ...)", () => {
    const sub = db.selectFrom("employees").select("id")
    const q = db
      .update("employees")
      .set({ managerId: scalar(sub) })
      .where(({ employees }) => employees.id.eq(1))
      .toSQL()
    expect(q.sql).toContain("SET")
    expect(q.sql).toContain("(SELECT")
  })

  it("scalar subquery in select", () => {
    const sub = db.selectFrom("employees").select("name")
    const q = db
      .selectFrom("employees")
      .select({ sub_name: scalar(sub) })
      .toSQL()
    expect(q.sql).toContain("(SELECT")
    expect(q.sql).toContain('"sub_name"')
  })
})

describe("Expression.asc() / Expression.desc()", () => {
  it("asc() returns order spec", () => {
    const spec = column<number>("id").asc()
    expect(spec.direction).toBe("ASC")
  })

  it("desc() returns order spec", () => {
    const spec = column<number>("id").desc()
    expect(spec.direction).toBe("DESC")
  })
})

describe("RETURNING with expression", () => {
  it("returning an expression on INSERT", () => {
    const q = db
      .insertInto("employees")
      .values({ name: "Alice", managerId: 0 })
      .returning({ status: val("done") })
      .toSQL()
    expect(q.sql).toContain("RETURNING")
    expect(q.sql).toContain('"status"')
  })
})
