import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { diffSchemas, MigrationRenameError } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { integer, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { grant, role } from "../../src/schema/role.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const steps = (dialect: Dialect, before: unknown, after: unknown, renames: object): string[] =>
  planMigration(
    sumak({ dialect, schema: defineSchema({ tables: {} }) }),
    before as never,
    after as never,
    { renames, allowDestructive: true },
  ).steps.map((s) => s.sql)

const make = (users: string, code: string, extra: Record<string, any> = {}) => ({
  [users]: defineTable(
    users,
    { id: integer().primaryKey(), [code]: varchar(20).notNull(), ...extra },
    {
      constraints: { uniques: [[code]] },
      indexes: [{ name: "ix_code", columns: [code, "id"] }],
    } as never,
  ),
  posts: {
    id: integer().primaryKey(),
    code: varchar(20).references(users as never, code as never),
  },
})

describe("what a rename carries along", () => {
  it.each<[string, Dialect, string]>([
    ["pg", pgDialect(), 'ALTER TABLE "users" RENAME COLUMN "code" TO "handle"'],
    ["mysql", mysqlDialect(), "ALTER TABLE `users` RENAME COLUMN `code` TO `handle`"],
    ["sqlite", sqliteDialect(), 'ALTER TABLE "users" RENAME COLUMN "code" TO "handle"'],
    ["mssql", mssqlDialect(), "EXEC sp_rename N'users.code', N'handle', N'COLUMN'"],
  ])("a key, an index and a reference follow a column on %s", (_, dialect, rename) => {
    const all = steps(dialect, make("users", "code"), make("users", "handle"), {
      columns: { "users.code": "handle" },
    })
    expect(all).toEqual([rename])
  })

  it("the references follow a table", () => {
    const renames = { tables: { users: "people" } }
    for (const dialect of [pgDialect(), mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      const all = steps(dialect, make("users", "code"), make("people", "code"), renames)
      expect(all).toHaveLength(1)
    }
  })

  it("the table is renamed before its columns are dropped", () => {
    const before = make("users", "code", { old: integer() })
    const renames = { tables: { users: "people" } }
    expect(steps(pgDialect(), before, make("people", "code"), renames)).toEqual([
      'ALTER TABLE "users" RENAME TO "people"',
      'ALTER TABLE "people" DROP COLUMN "old"',
    ])
  })

  it("the table is renamed before a grant is taken back", () => {
    const schema = (table: string, privileges: "SELECT"[]) =>
      defineSchema({
        roles: { app: role({ login: false }) },
        grants: privileges.map((p) => grant(p, table).to("app")),
        tables: { [table]: { id: integer().primaryKey() } },
      } as never)
    const all = steps(pgDialect(), schema("users", ["SELECT"]), schema("people", []), {
      tables: { users: "people" },
    })
    expect(all[0]).toBe('ALTER TABLE "users" RENAME TO "people"')
    expect(all[1]).toMatch(/^REVOKE SELECT ON TABLE "people"/)
  })

  it("a renamed column gets and loses a key of its own", () => {
    const users = (column: object) => ({ users: { id: integer().primaryKey(), ...column } })
    const renames = { columns: { "users.code": "handle" } }
    const plain = varchar(20)
    expect(
      steps(pgDialect(), users({ code: plain }), users({ handle: plain.unique() }), renames),
    ).toEqual([
      'ALTER TABLE "users" RENAME COLUMN "code" TO "handle"',
      'ALTER TABLE "users" ADD CONSTRAINT "users_handle_key" UNIQUE ("handle")',
    ])
    expect(
      steps(pgDialect(), users({ code: plain.unique() }), users({ handle: plain }), renames),
    ).toEqual([
      'ALTER TABLE "users" DROP CONSTRAINT "users_code_key"',
      'ALTER TABLE "users" RENAME COLUMN "code" TO "handle"',
    ])
  })
})

describe("a rename entry", () => {
  const table = { id: integer().primaryKey() }

  it("for a table neither side has throws", () => {
    const run = (tables: Record<string, string>) => () =>
      diffSchemas({ users: table }, { people: table }, { renames: { tables } })
    expect(run({ usrs: "people" })).toThrow(MigrationRenameError)
    expect(run({ usrs: "people" })).toThrow(
      'renames.tables["usrs"]: table not in the before schema',
    )
    expect(run({ users: "peple" })).toThrow(
      'renames.tables["users"]: target table "peple" not in the after schema',
    )
  })

  it("is skipped when the plan creates the table, or it is applied", () => {
    const renames = { tables: { users: "people" }, columns: { "people.a": "id" } }
    expect(diffSchemas({}, { people: table }, { renames }).map((n) => n.type)).toEqual([
      "create_table",
    ])
    expect(diffSchemas({ people: table }, { people: table }, { renames })).toEqual([])
  })

  it("cannot give two columns one name", () => {
    const columns = { "t.a": "c", "t.b": "c" }
    expect(() =>
      diffSchemas(
        { t: { a: integer(), b: integer() } },
        { t: { c: integer() } },
        { renames: { columns } },
      ),
    ).toThrow('renames.columns["t.b"]: "c" is the new name of another column')
  })
})
