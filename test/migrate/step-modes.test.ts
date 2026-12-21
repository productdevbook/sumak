import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { DestructiveMigrationError, diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { EnumMigrationError } from "../../src/migrate/schema-objects.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"

const make = (values: [string, ...string[]], first?: string) => {
  const mood = namedEnum("mood", values)
  const column = mood.column()
  return defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        feeling: first === undefined ? column : column.defaultTo(first),
        note: text(),
      },
    },
    enums: [mood],
  })
}

const plan = (before: unknown, after: unknown, opts = {}) =>
  planMigration(
    sumak({ dialect: pgDialect(), schema: after as never }),
    before as never,
    after as never,
    opts,
  )

describe("the modes of a plan", () => {
  it("put ADD VALUE first, each in a transaction of its own", () => {
    const p = plan(make(["a"], "a"), make(["a", "b", "c"], "c"))
    expect(p.steps.map((s, i) => [p.modes[i], s.sql])).toEqual([
      ["own", `ALTER TYPE "mood" ADD VALUE 'b'`],
      ["own", `ALTER TYPE "mood" ADD VALUE 'c'`],
      ["shared", `ALTER TABLE "users" ALTER COLUMN "feeling" SET DEFAULT 'c'`],
    ])
  })

  it("are none on MySQL and MariaDB, and shared elsewhere", () => {
    const schema = defineSchema({ tables: { t: { id: integer().primaryKey() } } })
    const modes = (dialect: Parameters<typeof sumak>[0]["dialect"]) =>
      planMigration(sumak({ dialect, schema }), {}, schema).modes
    expect(modes(mysqlDialect())).toEqual(["none"])
    expect(modes(mysqlDialect({ flavor: "mariadb", version: "10.11" }))).toEqual(["none"])
    expect(modes(pgDialect())).toEqual(["shared"])
    expect(modes(sqliteDialect())).toEqual(["shared"])
    expect(modes(mssqlDialect())).toEqual(["shared"])
  })
})

describe("enumRebuild", () => {
  const before = make(["a", "b", "c"], "a")
  const after = make(["c", "a"], "a")

  it("renames, creates, casts through text and drops the old type", () => {
    const p = plan(before, after, { enumRebuild: true, allowDestructive: true })
    expect(p.steps.map((s) => s.sql)).toEqual([
      'ALTER TYPE "mood" RENAME TO "mood__sumak_old"',
      `CREATE TYPE "mood" AS ENUM ('c', 'a')`,
      'ALTER TABLE "users" ALTER COLUMN "feeling" DROP DEFAULT',
      'ALTER TABLE "users" ALTER COLUMN "feeling" SET DATA TYPE mood USING "feeling"::text::"mood"',
      `ALTER TABLE "users" ALTER COLUMN "feeling" SET DEFAULT 'a'`,
      'DROP TYPE "mood__sumak_old"',
    ])
    expect(new Set(p.modes)).toEqual(new Set(["shared"]))
    expect(p.hasDestructiveSteps).toBe(true)
  })

  it("leaves a column without a default alone, and sets a changed default once", () => {
    const opts = { enumRebuild: true, allowDestructive: true }
    const bare = plan(make(["a", "b"]), make(["b"]), opts).steps.map((s) => s.sql)
    expect(bare.filter((s) => s.includes("DEFAULT"))).toEqual([])
    const moved = plan(make(["a", "b"], "a"), make(["b"], "b"), opts).steps.map((s) => s.sql)
    expect(moved.filter((s) => s.includes("SET DEFAULT"))).toEqual([
      `ALTER TABLE "users" ALTER COLUMN "feeling" SET DEFAULT 'b'`,
    ])
  })

  it("still adds values in place when none is removed or reordered", () => {
    const p = plan(make(["a"]), make(["a", "b"]), { enumRebuild: true })
    expect(p.steps.map((s) => s.sql)).toEqual([`ALTER TYPE "mood" ADD VALUE 'b'`])
  })

  it("is refused without it, and without allowDestructive", () => {
    expect(() => diffSchemas(before, after, { allowDestructive: true })).toThrow(EnumMigrationError)
    expect(() => diffSchemas(before, after, { enumRebuild: true })).toThrow(
      DestructiveMigrationError,
    )
    expect(() =>
      diffSchemas(before, after, { enumRebuild: true, allowDestructive: "ignore" }),
    ).toThrow(EnumMigrationError)
  })
})
