import { describe, expect, it } from "vitest"

import { compileDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { integer, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { TableConstraints } from "../../src/schema/table.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })

function users(constraints: TableConstraints) {
  return {
    users: defineTable("users", { id: serial().primaryKey(), age: integer() }, { constraints }),
  }
}

function steps(before: ReturnType<typeof users>, after: ReturnType<typeof users>): string[] {
  return diffSchemas(before, after, { allowDestructive: true }).map(
    (n) => (compileDDL(db, n) as { sql: string }).sql,
  )
}

describe("diffSchemas — named constraints compare by body", () => {
  it("re-creates a CHECK whose body changed", () => {
    const before = users({ checks: [{ name: "age_pos", expression: '"age" >= 0' }] })
    const after = users({ checks: [{ name: "age_pos", expression: '"age" >= 18' }] })
    expect(steps(before, after)).toEqual([
      'ALTER TABLE "users" DROP CONSTRAINT "age_pos"',
      'ALTER TABLE "users" ADD CONSTRAINT "age_pos" CHECK ("age" >= 18)',
    ])
  })

  it("re-creates a named foreign key whose onDelete changed", () => {
    const fk = (onDelete?: "CASCADE") => ({
      foreignKeys: [
        {
          name: "users_age_fk",
          columns: ["age"],
          references: { table: "users", columns: ["id"] },
          ...(onDelete ? { onDelete } : {}),
        },
      ],
    })
    expect(steps(users(fk()), users(fk("CASCADE")))).toEqual([
      'ALTER TABLE "users" DROP CONSTRAINT "users_age_fk"',
      'ALTER TABLE "users" ADD CONSTRAINT "users_age_fk" FOREIGN KEY ("age") REFERENCES "users" ("id") ON DELETE CASCADE',
    ])
  })

  it("re-creates a named unique whose columns changed", () => {
    const uq = (columns: string[]) => ({ uniques: [{ name: "uq", columns }] })
    expect(steps(users(uq(["age"])), users(uq(["id", "age"])))).toHaveLength(2)
  })

  it("plans nothing for unchanged named constraints", () => {
    const make = () =>
      users({
        checks: [{ name: "age_pos", expression: '"age" >= 0' }],
        uniques: [{ name: "uq", columns: ["age"] }],
        foreignKeys: [
          {
            name: "users_age_fk",
            columns: ["age"],
            references: { table: "users", columns: ["id"] },
            onDelete: "CASCADE",
          },
        ],
      })
    expect(diffSchemas(make(), make())).toEqual([])
    expect(planMigration(db, make(), make()).steps).toEqual([])
  })

  it("under ignore, a changed constraint is left as it is", () => {
    const before = users({ checks: [{ name: "age_pos", expression: '"age" >= 0' }] })
    const after = users({ checks: [{ name: "age_pos", expression: '"age" >= 18' }] })
    expect(diffSchemas(before, after, { allowDestructive: "ignore" })).toEqual([])
  })
})
