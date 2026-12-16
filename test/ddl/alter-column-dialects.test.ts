import { describe, expect, it } from "vitest"

import type { AlterColumnSet } from "../../src/ast/ddl-nodes.ts"
import { lit } from "../../src/ast/expression.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { DDLPrinter } from "../../src/printer/ddl.ts"
import type { SQLDialect } from "../../src/types.ts"

function alter(dialect: SQLDialect, set: AlterColumnSet): string {
  return new DDLPrinter(dialect).print({
    type: "alter_table",
    table: { type: "table_ref", name: "users" },
    actions: [{ kind: "alter_column", column: "age", set }],
  }).sql
}

const setDefault: AlterColumnSet = { type: "set_default", value: lit(0) }
const using = lit(1)

describe("ALTER COLUMN per dialect", () => {
  describe("pg", () => {
    it("set_not_null", () => {
      expect(alter("pg", { type: "set_not_null" })).toBe(
        'ALTER TABLE "users" ALTER COLUMN "age" SET NOT NULL',
      )
    })
    it("drop_not_null", () => {
      expect(alter("pg", { type: "drop_not_null" })).toBe(
        'ALTER TABLE "users" ALTER COLUMN "age" DROP NOT NULL',
      )
    })
    it("set_default", () => {
      expect(alter("pg", setDefault)).toBe('ALTER TABLE "users" ALTER COLUMN "age" SET DEFAULT 0')
    })
    it("drop_default", () => {
      expect(alter("pg", { type: "drop_default" })).toBe(
        'ALTER TABLE "users" ALTER COLUMN "age" DROP DEFAULT',
      )
    })
    it("set_data_type with USING", () => {
      expect(alter("pg", { type: "set_data_type", dataType: "bigint", using })).toBe(
        'ALTER TABLE "users" ALTER COLUMN "age" SET DATA TYPE bigint USING 1',
      )
    })
  })

  describe("mysql", () => {
    it("set_default", () => {
      expect(alter("mysql", setDefault)).toBe(
        "ALTER TABLE `users` ALTER COLUMN `age` SET DEFAULT 0",
      )
    })
    it("drop_default", () => {
      expect(alter("mysql", { type: "drop_default" })).toBe(
        "ALTER TABLE `users` ALTER COLUMN `age` DROP DEFAULT",
      )
    })
    it.each<AlterColumnSet>([
      { type: "set_not_null" },
      { type: "drop_not_null" },
      { type: "set_data_type", dataType: "bigint" },
    ])("$type throws, naming MODIFY COLUMN", (set) => {
      expect(() => alter("mysql", set)).toThrow(UnsupportedDialectFeatureError)
      expect(() => alter("mysql", set)).toThrow(/MODIFY COLUMN/)
    })
  })

  describe("mssql", () => {
    it("set_data_type drops USING and restates nullability", () => {
      expect(
        alter("mssql", { type: "set_data_type", dataType: "bigint", using, notNull: true }),
      ).toBe("ALTER TABLE [users] ALTER COLUMN [age] bigint NOT NULL")
      expect(alter("mssql", { type: "set_data_type", dataType: "bigint", notNull: false })).toBe(
        "ALTER TABLE [users] ALTER COLUMN [age] bigint NULL",
      )
    })
    it("set_data_type without notNull throws instead of making the column nullable", () => {
      expect(() => alter("mssql", { type: "set_data_type", dataType: "bigint" })).toThrow(
        /reset the column to nullable/,
      )
    })
    it("set_default adds an unnamed default constraint", () => {
      expect(alter("mssql", setDefault)).toBe("ALTER TABLE [users] ADD DEFAULT 0 FOR [age]")
    })
    it.each<AlterColumnSet>([{ type: "set_not_null" }, { type: "drop_not_null" }])(
      "$type throws, asking for the type",
      (set) => {
        expect(() => alter("mssql", set)).toThrow(UnsupportedDialectFeatureError)
        expect(() => alter("mssql", set)).toThrow(/type restated/)
      },
    )
    it("drop_default throws, naming the constraint", () => {
      expect(() => alter("mssql", { type: "drop_default" })).toThrow(UnsupportedDialectFeatureError)
      expect(() => alter("mssql", { type: "drop_default" })).toThrow(/named constraints/)
    })
  })

  describe("sqlite", () => {
    it.each<AlterColumnSet>([
      { type: "set_not_null" },
      { type: "drop_not_null" },
      setDefault,
      { type: "drop_default" },
      { type: "set_data_type", dataType: "bigint" },
    ])("$type throws", (set) => {
      expect(() => alter("sqlite", set)).toThrow(UnsupportedDialectFeatureError)
      expect(() => alter("sqlite", set)).toThrow("ALTER COLUMN is not supported in sqlite")
    })
  })
})
