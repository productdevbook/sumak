import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidMigrationPlanError } from "../../src/errors.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { bigint, integer, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

type Dialect = Parameters<typeof sumak>[0]["dialect"]
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tables = Record<string, any>

const steps = (dialect: Dialect, before: Tables, after: Tables, opts = {}): string[] =>
  planMigration(
    sumak({ dialect, schema: defineSchema({ tables: after }) }),
    before,
    after,
    opts,
  ).steps.map((s) => s.sql)

type Column = typeof integer | typeof bigint
const keyed = (id: Column, ref: Column = id): Tables => ({
  users: { id: id().primaryKey() },
  posts: { user_id: ref().references("users", "id").onDelete("SET NULL") },
})

describe("a type change under a foreign key", () => {
  it("drops the key, modifies each column and adds the key back on MySQL and MariaDB", () => {
    for (const dialect of [mysqlDialect(), mysqlDialect({ flavor: "mariadb", version: "10.11" })]) {
      expect(steps(dialect, keyed(integer), keyed(bigint))).toEqual([
        "ALTER TABLE `posts` DROP FOREIGN KEY `posts_user_id_fkey`",
        "ALTER TABLE `users` MODIFY COLUMN `id` bigint NOT NULL",
        "ALTER TABLE `posts` MODIFY COLUMN `user_id` bigint",
        "ALTER TABLE `posts` ADD CONSTRAINT `posts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL",
      ])
    }
  })

  it("leaves the plan of PostgreSQL as it is", () => {
    expect(steps(pgDialect(), keyed(integer), keyed(bigint))).toEqual([
      'ALTER TABLE "users" ALTER COLUMN "id" SET DATA TYPE bigint',
      'ALTER TABLE "posts" ALTER COLUMN "user_id" SET DATA TYPE bigint',
    ])
  })

  it.each([
    ["mysql", mysqlDialect()],
    ["mssql", mssqlDialect()],
  ])("on %s names the key whose other side does not change", (_, dialect) => {
    const parent = () => steps(dialect, keyed(integer), keyed(bigint, integer))
    expect(parent).toThrow(InvalidMigrationPlanError)
    expect(parent).toThrow(/foreign key "posts_user_id_fkey".*also uses "posts"\."user_id"/)
    const child = () => steps(dialect, keyed(integer), keyed(integer, bigint))
    expect(child).toThrow(/foreign key "posts_user_id_fkey".*also uses "users"\."id"/)
  })

  it("does not touch a key when only other columns change", () => {
    const withNote = (note: Tables[string]): Tables => {
      const t = keyed(integer)
      return { ...t, posts: { ...t.posts, note } }
    }
    expect(steps(mysqlDialect(), withNote(integer()), withNote(bigint()))).toEqual([
      "ALTER TABLE `posts` MODIFY COLUMN `note` bigint",
    ])
  })

  it("adds the key of a new table after the column it references has its type", () => {
    const before = { users: { id: integer().primaryKey() } }
    expect(steps(mysqlDialect(), before, keyed(bigint))).toEqual([
      "CREATE TABLE `posts` (`user_id` bigint)",
      "ALTER TABLE `users` MODIFY COLUMN `id` bigint NOT NULL",
      "ALTER TABLE `posts` ADD CONSTRAINT `posts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL",
    ])
    const added = steps(
      mysqlDialect(),
      { posts: { n: integer() }, ...before },
      { ...keyed(bigint), posts: { n: integer(), user_id: bigint().references("users", "id") } },
    )
    expect(added).toEqual([
      "ALTER TABLE `users` MODIFY COLUMN `id` bigint NOT NULL",
      "ALTER TABLE `posts` ADD COLUMN `user_id` bigint",
      "ALTER TABLE `posts` ADD CONSTRAINT `posts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)",
    ])
    const mssql = steps(mssqlDialect(), before, keyed(bigint))
    expect(mssql[0]).toBe("CREATE TABLE [posts] ([user_id] bigint)")
    expect(mssql.at(-1)).toContain("ADD CONSTRAINT [posts_user_id_fkey] FOREIGN KEY")
  })

  it("adds a new unique key after its column has a type that can hold one", () => {
    const make = (type: Column, code: Tables[string]): Tables => {
      const t = keyed(type)
      return { ...t, users: { ...t.users, code } }
    }
    const all = steps(mysqlDialect(), make(integer, text()), make(bigint, varchar(10).unique()), {
      allowDestructive: true,
    })
    const at = (part: string): number => all.findIndex((s) => s.includes(part))
    expect(at("MODIFY COLUMN `code`")).toBeGreaterThan(-1)
    expect(at("UNIQUE (`code`)")).toBeGreaterThan(at("MODIFY COLUMN `code`"))
  })

  it("renames a column before the lifted steps use its new name", () => {
    const n = (type: Column) => type().notNull().defaultTo(1)
    const all = steps(
      mssqlDialect(),
      { a: { x: n(integer) }, b: { old: n(integer) } },
      { a: { x: n(bigint) }, b: { fresh: n(bigint) } },
      { renames: { columns: { "b.old": "fresh" } } },
    )
    const renamed = all.findIndex((s) => s.startsWith("EXEC sp_rename"))
    const dropped = all.findIndex((s) => s.startsWith("DECLARE") && s.includes("N'fresh'"))
    expect(renamed).toBeGreaterThan(-1)
    expect(dropped).toBeGreaterThan(renamed)
  })

  it("asks for the name of a key that has none", () => {
    const composite = (type: Column): Tables => ({
      p: defineTable(
        "p",
        { a: type().notNull(), b: type().notNull() },
        { constraints: { primaryKey: ["a", "b"] } },
      ),
      c: defineTable(
        "c",
        { a: type(), b: type() },
        {
          constraints: {
            foreignKeys: [{ columns: ["a", "b"], references: { table: "p", columns: ["a", "b"] } }],
          },
        },
      ),
    })
    expect(() => steps(mysqlDialect(), composite(integer), composite(bigint))).toThrow(
      /foreign key on "c" \(a, b\).*no name/,
    )
  })
})

describe("a type change on SQL Server", () => {
  const make = (type: Column): Tables => ({
    users: defineTable(
      "users",
      {
        id: type().primaryKey(),
        n: type().notNull().defaultTo(5),
        note: text(),
      },
      {
        constraints: {
          uniques: [{ name: "users_n_key", columns: ["n"] }],
          checks: [
            { name: "users_n_min", expression: "n > 0" },
            { name: "users_note_len", expression: "len(note) > 0" },
          ],
        },
        indexes: [{ name: "users_n_idx", columns: ["n"] }],
      },
    ),
    posts: { user_id: type().references("users", "id") },
  })

  it("drops every object on the column, states the nullability, and adds them in reverse", () => {
    const all = steps(mssqlDialect(), make(integer), make(bigint))
    expect(
      all.map((s) =>
        s
          .replace(/^DECLARE[\s\S]*sp_executesql @\w+; /, "")
          .replace(/^DECLARE[\s\S]*$/, "<look the primary key up and drop it>"),
      ),
    ).toEqual([
      "ALTER TABLE [posts] DROP CONSTRAINT [posts_user_id_fkey]",
      "<look the primary key up and drop it>",
      "ALTER TABLE [users] DROP CONSTRAINT [users_n_key]",
      "ALTER TABLE [users] DROP CONSTRAINT [users_n_min]",
      "DROP INDEX IF EXISTS [users_n_idx] ON [users]",
      "<look the primary key up and drop it>",
      "ALTER TABLE [users] ALTER COLUMN [id] bigint NOT NULL",
      "ALTER TABLE [users] ALTER COLUMN [n] bigint NOT NULL",
      "ALTER TABLE [posts] ALTER COLUMN [user_id] bigint NULL",
      "ALTER TABLE [users] ADD DEFAULT 5 FOR [n]",
      "CREATE INDEX [users_n_idx] ON [users] ([n])",
      "ALTER TABLE [users] ADD CONSTRAINT [users_n_min] CHECK (n > 0)",
      "ALTER TABLE [users] ADD CONSTRAINT [users_n_key] UNIQUE ([n])",
      "ALTER TABLE [users] ADD CONSTRAINT [users_pkey] PRIMARY KEY ([id])",
      "ALTER TABLE [posts] ADD CONSTRAINT [posts_user_id_fkey] FOREIGN KEY ([user_id]) REFERENCES [users] ([id])",
    ])
    const lookups = all.filter((s) => s.startsWith("DECLARE"))
    expect(lookups[0]).toContain("sys.key_constraints")
    expect(lookups[1]).toContain("sys.default_constraints")
  })
})

describe("a column rename on SQL Server", () => {
  const renames = { columns: { "t.old": "fresh" } }
  // As readLiveSchema() gives both sides: raw SQL already has the new name.
  const make = (code: string): Tables => ({
    t: defineTable(
      "t",
      {
        id: integer().primaryKey(),
        [code]: varchar(20).notNull().unique().oneOf(["a", "b"]),
        size: integer().generatedAlwaysAs(sql.unsafe("len(fresh)")),
      },
      {
        constraints: {
          checks: [
            { name: "t_len", expression: "len(fresh) < 9" },
            { name: "t_id", expression: "id > 0" },
          ],
        },
        indexes: [
          { name: "t_plain", columns: [code] },
          { name: "t_some", columns: ["id"], where: sql.unsafe("fresh <> 'a'") },
          { name: "t_size", columns: ["size"] },
        ],
      } as never,
    ),
  })
  const plan = (before: Tables, after: Tables, opts: object) =>
    planMigration(
      sumak({ dialect: mssqlDialect(), schema: defineSchema({ tables: after }) }),
      before,
      after,
      opts,
    )

  it("takes off what reads the column, renames, and puts it back in reverse", () => {
    const { steps: found, hasDestructiveSteps } = plan(make("old"), make("fresh"), { renames })
    expect(found.map((s) => s.sql)).toEqual([
      "ALTER TABLE [t] DROP CONSTRAINT [t_len]",
      "ALTER TABLE [t] DROP CONSTRAINT [t_old_check]",
      "DROP INDEX IF EXISTS [t_some] ON [t]",
      "DROP INDEX IF EXISTS [t_size] ON [t]",
      "ALTER TABLE [t] DROP COLUMN [size]",
      "EXEC sp_rename N't.old', N'fresh', N'COLUMN'",
      expect.stringMatching(/^ALTER TABLE \[t\] ADD \[size\] AS \(+len\(fresh\)\)+$/),
      "CREATE INDEX [t_size] ON [t] ([size])",
      expect.stringMatching(/^CREATE INDEX \[t_some\] ON \[t\] \(\[id\]\) WHERE .*fresh <> 'a'/),
      "ALTER TABLE [t] ADD CONSTRAINT [t_fresh_check] CHECK (([fresh] IN (N'a', N'b')))",
      "ALTER TABLE [t] ADD CONSTRAINT [t_len] CHECK (len(fresh) < 9)",
    ])
    expect(hasDestructiveSteps).toBe(false)
  })

  it("adds a renamed computed column again instead of renaming it", () => {
    const computed = (name: string): Tables => ({
      t: { id: integer(), [name]: integer().generatedAlwaysAs(sql.unsafe("id * 2")) },
    })
    const all = steps(mssqlDialect(), computed("old"), computed("fresh"), { renames })
    expect(all).toEqual([
      "ALTER TABLE [t] DROP COLUMN [old]",
      expect.stringMatching(/^ALTER TABLE \[t\] ADD \[fresh\] AS \(+id \* 2\)+$/),
    ])
  })

  it("lifts a check once when the type of its column changes too", () => {
    const typed = (name: string, type: Column): Tables => ({
      t: defineTable("t", { [name]: type().notNull() } as never, {
        constraints: { checks: [{ name: "t_min", expression: "fresh > 0" }] },
      }),
    })
    expect(
      steps(mssqlDialect(), typed("old", integer), typed("fresh", bigint), { renames }),
    ).toEqual([
      "ALTER TABLE [t] DROP CONSTRAINT [t_min]",
      "EXEC sp_rename N't.old', N'fresh', N'COLUMN'",
      "ALTER TABLE [t] ALTER COLUMN [fresh] bigint NOT NULL",
      "ALTER TABLE [t] ADD CONSTRAINT [t_min] CHECK (fresh > 0)",
    ])
  })

  it("asks for the name of a check that has none", () => {
    const unnamed = (name: string): Tables => ({
      t: defineTable("t", { [name]: integer() } as never, {
        constraints: { checks: [{ expression: "fresh > 0" }] },
      }),
    })
    expect(() => steps(mssqlDialect(), unnamed("old"), unnamed("fresh"), { renames })).toThrow(
      /cannot rename a column on mssql: the check constraint on "t"/,
    )
  })
})
