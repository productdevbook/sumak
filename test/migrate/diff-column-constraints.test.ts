import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { DestructiveMigrationError, diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { ColumnBuilder, integer, serial, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const dialects = {
  pg: () => pgDialect(),
  sqlite: sqliteDialect,
  mysql: () => mysqlDialect(),
  mssql: mssqlDialect,
}

type Name = keyof typeof dialects

function plan(name: Name, from: Record<string, any>, to: Record<string, any>): string[] {
  const db = sumak({ dialect: dialects[name](), schema: defineSchema({ tables: to }) })
  return planMigration(db, from, to, { allowDestructive: true }).steps.map((s) => s.sql)
}

const base = {
  users: { id: serial().primaryKey(), email: varchar(50) },
  posts: { id: serial().primaryKey(), authorId: integer(), age: integer() },
}
const constrained = {
  users: { id: serial().primaryKey(), email: varchar(50).unique() },
  posts: {
    id: serial().primaryKey(),
    authorId: integer().references("users", "id"),
    age: integer().check("age >= 0"),
  },
}

describe("column-level constraints added to an existing column", () => {
  it("pg adds a named constraint for each", () => {
    expect(plan("pg", base, constrained)).toEqual([
      'ALTER TABLE "users" ADD CONSTRAINT "users_email_key" UNIQUE ("email")',
      'ALTER TABLE "posts" ADD CONSTRAINT "posts_age_check" CHECK (age >= 0)',
      'ALTER TABLE "posts" ADD CONSTRAINT "posts_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users" ("id")',
    ])
  })

  it("mysql adds a named constraint for each", () => {
    expect(plan("mysql", base, constrained)).toEqual([
      "ALTER TABLE `users` ADD CONSTRAINT `users_email_key` UNIQUE (`email`)",
      "ALTER TABLE `posts` ADD CONSTRAINT `posts_age_check` CHECK (age >= 0)",
      "ALTER TABLE `posts` ADD CONSTRAINT `posts_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `users` (`id`)",
    ])
  })

  it("mssql adds a named constraint for each", () => {
    expect(plan("mssql", base, constrained)).toEqual([
      "ALTER TABLE [users] ADD CONSTRAINT [users_email_key] UNIQUE ([email])",
      "ALTER TABLE [posts] ADD CONSTRAINT [posts_age_check] CHECK (age >= 0)",
      "ALTER TABLE [posts] ADD CONSTRAINT [posts_authorId_fkey] FOREIGN KEY ([authorId]) REFERENCES [users] ([id])",
    ])
  })

  it("sqlite rebuilds each table, and once per table", () => {
    expect(plan("sqlite", base, constrained)).toEqual([
      'CREATE TABLE "__sumak_new_users" ("id" integer PRIMARY KEY NOT NULL, "email" varchar(50) UNIQUE)',
      'INSERT INTO "__sumak_new_users" (rowid, "id", "email") SELECT rowid, "id", "email" FROM "users"',
      'DROP TABLE "users"',
      'ALTER TABLE "__sumak_new_users" RENAME TO "users"',
      'CREATE TABLE "__sumak_new_posts" ("id" integer PRIMARY KEY NOT NULL, "authorId" integer REFERENCES "users"("id"), "age" integer CHECK (age >= 0))',
      'INSERT INTO "__sumak_new_posts" (rowid, "id", "authorId", "age") SELECT rowid, "id", "authorId", "age" FROM "posts"',
      'DROP TABLE "posts"',
      'ALTER TABLE "__sumak_new_posts" RENAME TO "posts"',
    ])
    expect(plan("sqlite", constrained, base)).toContain(
      'CREATE TABLE "__sumak_new_posts" ("id" integer PRIMARY KEY NOT NULL, "authorId" integer, "age" integer)',
    )
  })

  it("diffSchemas returns the constraints as add_constraint actions named after table and column", () => {
    const nodes = diffSchemas(base, constrained)
    const added = nodes.flatMap((n) =>
      n.type === "alter_table"
        ? n.actions.flatMap((a) =>
            a.kind === "add_constraint" ? [`${n.table.name}:${a.constraint.name}`] : [],
          )
        : [],
    )
    expect(added).toEqual([
      "users:users_email_key",
      "posts:posts_age_check",
      "posts:posts_authorId_fkey",
    ])
  })

  it("keeps a new foreign key after every column change, so a referenced column has its new type first", () => {
    const before = {
      posts: { id: serial().primaryKey(), authorId: integer() },
      users: { id: new ColumnBuilder("bigint").primaryKey() },
    }
    const after = {
      posts: { id: serial().primaryKey(), authorId: integer().references("users", "id") },
      users: { id: integer().primaryKey() },
    }
    expect(plan("mysql", before, after)).toEqual([
      "ALTER TABLE `users` MODIFY COLUMN `id` integer NOT NULL",
      "ALTER TABLE `posts` ADD CONSTRAINT `posts_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `users` (`id`)",
    ])
  })
})

describe("column-level constraints removed from an existing column", () => {
  it("drops them by the same names", () => {
    expect(plan("pg", constrained, base)).toEqual([
      'ALTER TABLE "users" DROP CONSTRAINT "users_email_key"',
      'ALTER TABLE "posts" DROP CONSTRAINT "posts_authorId_fkey", DROP CONSTRAINT "posts_age_check"',
    ])
    expect(plan("mysql", constrained, base)).toEqual([
      "ALTER TABLE `users` DROP CONSTRAINT `users_email_key`",
      "ALTER TABLE `posts` DROP CONSTRAINT `posts_authorId_fkey`, DROP CONSTRAINT `posts_age_check`",
    ])
    expect(plan("mssql", constrained, base)).toEqual([
      "ALTER TABLE [users] DROP CONSTRAINT [users_email_key]",
      "ALTER TABLE [posts] DROP CONSTRAINT [posts_authorId_fkey]",
      "ALTER TABLE [posts] DROP CONSTRAINT [posts_age_check]",
    ])
  })

  it("is gated by allowDestructive like any other constraint drop", () => {
    expect(() => diffSchemas(constrained, base)).toThrow(DestructiveMigrationError)
    expect(diffSchemas(constrained, base, { allowDestructive: "ignore" })).toEqual([])
  })

  it("drops the constraints of a dropped column before the column", () => {
    const after = {
      users: { id: serial().primaryKey() },
      posts: { id: serial().primaryKey() },
    }
    expect(plan("mysql", constrained, after)).toEqual([
      "ALTER TABLE `users` DROP CONSTRAINT `users_email_key`",
      "ALTER TABLE `posts` DROP CONSTRAINT `posts_authorId_fkey`, DROP CONSTRAINT `posts_age_check`",
      "ALTER TABLE `users` DROP COLUMN `email`",
      "ALTER TABLE `posts` DROP COLUMN `authorId`, DROP COLUMN `age`",
    ])
  })
})

describe("a changed column-level constraint", () => {
  it("drops and adds a foreign key whose action changed", () => {
    const cascade = {
      ...constrained,
      posts: {
        ...constrained.posts,
        authorId: integer().references("users", "id").onDelete("CASCADE"),
      },
    }
    expect(plan("pg", constrained, cascade)).toEqual([
      'ALTER TABLE "posts" DROP CONSTRAINT "posts_authorId_fkey"',
      'ALTER TABLE "posts" ADD CONSTRAINT "posts_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users" ("id") ON DELETE CASCADE',
    ])
  })

  it("drops and adds a check whose expression changed", () => {
    const stricter = {
      ...constrained,
      posts: { ...constrained.posts, age: integer().check("age > 0") },
    }
    expect(plan("mssql", constrained, stricter)).toEqual([
      "ALTER TABLE [posts] DROP CONSTRAINT [posts_age_check]",
      "ALTER TABLE [posts] ADD CONSTRAINT [posts_age_check] CHECK (age > 0)",
    ])
  })

  it("plans nothing when nothing changed", () => {
    for (const name of ["pg", "mysql", "mssql", "sqlite"] as const) {
      expect(plan(name, constrained, constrained)).toEqual([])
    }
  })
})

describe("column-level and table-level declarations of the same key", () => {
  const tableLevel = {
    users: defineTable(
      "users",
      { id: serial().primaryKey(), email: varchar(50) },
      { constraints: { uniques: [["email"]] } },
    ),
    posts: defineTable(
      "posts",
      { id: serial().primaryKey(), authorId: integer(), age: integer() },
      {
        constraints: {
          foreignKeys: [{ columns: ["authorId"], references: { table: "users", columns: ["id"] } }],
          checks: [{ expression: "age >= 0" }],
        },
      },
    ),
  }

  it("are equal", () => {
    for (const name of ["pg", "mysql", "mssql", "sqlite"] as const) {
      expect(plan(name, constrained, tableLevel)).toEqual([])
      expect(plan(name, tableLevel, constrained)).toEqual([])
    }
  })

  it("are equal to a named table-level constraint with the same body", () => {
    const named = {
      ...tableLevel,
      posts: defineTable(
        "posts",
        { id: serial().primaryKey(), authorId: integer(), age: integer() },
        {
          constraints: {
            foreignKeys: [
              {
                name: "fk_author",
                columns: ["authorId"],
                references: { table: "users", columns: ["id"] },
              },
            ],
          },
        },
      ),
    }
    const onlyForeignKey = {
      ...constrained,
      posts: {
        id: serial().primaryKey(),
        authorId: integer().references("users", "id"),
        age: integer(),
      },
    }
    expect(plan("pg", onlyForeignKey, named)).toEqual([])
    expect(plan("pg", named, onlyForeignKey)).toEqual([])
  })

  it("differ when the foreign key action differs", () => {
    const cascade = {
      ...tableLevel,
      posts: defineTable(
        "posts",
        { id: serial().primaryKey(), authorId: integer(), age: integer() },
        {
          constraints: {
            foreignKeys: [
              {
                columns: ["authorId"],
                references: { table: "users", columns: ["id"] },
                onDelete: "CASCADE" as const,
              },
            ],
            checks: [{ expression: "age >= 0" }],
          },
        },
      ),
    }
    expect(() => diffSchemas(constrained, cascade)).toThrow(DestructiveMigrationError)
  })
})

describe("a column check with a name of its own", () => {
  const checked = (name?: string) => ({
    t: { id: integer(), age: integer().check("age >= 0", name === undefined ? {} : { name }) },
  })
  const unchecked = { t: { id: integer(), age: integer() } }

  it("is added and dropped by that name", () => {
    expect(plan("pg", unchecked, checked("ck_age"))).toEqual([
      'ALTER TABLE "t" ADD CONSTRAINT "ck_age" CHECK (age >= 0)',
    ])
    expect(plan("mysql", checked("ck_age"), unchecked)).toEqual([
      "ALTER TABLE `t` DROP CONSTRAINT `ck_age`",
    ])
    expect(plan("mssql", checked("ck_age"), { t: { id: integer() } })).toEqual([
      "ALTER TABLE [t] DROP CONSTRAINT [ck_age]",
      "ALTER TABLE [t] DROP COLUMN [age]",
    ])
  })

  it.each([
    [undefined, "ck_age", "t_age_check", "ck_age"],
    ["ck_age", undefined, "ck_age", "t_age_check"],
    ["ck_age", "ck_positive", "ck_age", "ck_positive"],
  ])("from %s to %s is another constraint", (from, to, dropped, added) => {
    expect(plan("pg", checked(from), checked(to))).toEqual([
      `ALTER TABLE "t" DROP CONSTRAINT "${dropped}"`,
      `ALTER TABLE "t" ADD CONSTRAINT "${added}" CHECK (age >= 0)`,
    ])
  })

  it("plans nothing for the same name, on the column, on the table or the one it gets anyway", () => {
    const onTable = {
      t: defineTable(
        "t",
        { id: integer(), age: integer() },
        { constraints: { checks: [{ name: "ck_age", expression: "age >= 0" }] } },
      ),
    }
    for (const name of ["pg", "mysql", "mssql", "sqlite"] as const) {
      expect(plan(name, checked("ck_age"), checked("ck_age"))).toEqual([])
      expect(plan(name, checked("ck_age"), onTable)).toEqual([])
      expect(plan(name, onTable, checked("ck_age"))).toEqual([])
      expect(plan(name, checked(), checked("t_age_check"))).toEqual([])
    }
  })
})

describe("a MySQL database created by 0.2.x", () => {
  const live = {
    users: { id: new ColumnBuilder("bigint unsigned auto_increment").primaryKey() },
    posts: { id: serial().primaryKey(), authorId: integer() },
  }
  const desired = {
    users: { id: serial().primaryKey() },
    posts: { id: serial().primaryKey(), authorId: integer().references("users", "id") },
  }

  it("plans the change of the unsigned bigint id to int, then the foreign key", () => {
    expect(plan("mysql", live, desired)).toEqual([
      "ALTER TABLE `users` MODIFY COLUMN `id` int AUTO_INCREMENT NOT NULL",
      "ALTER TABLE `posts` ADD CONSTRAINT `posts_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `users` (`id`)",
    ])
  })

  it("takes a foreign key off and puts it back when both of its columns change", () => {
    const withKey = {
      users: live.users,
      posts: defineTable(
        "posts",
        { id: serial().primaryKey(), authorId: new ColumnBuilder("bigint unsigned") },
        {
          constraints: {
            foreignKeys: [
              {
                name: "posts_author",
                columns: ["authorId"],
                references: { table: "users", columns: ["id"] },
              },
            ],
          },
        },
      ),
    }
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables: desired }) })
    expect(
      planMigration(db, withKey, desired, { allowDestructive: true }).steps.map((s) => s.sql),
    ).toEqual([
      "ALTER TABLE `posts` DROP FOREIGN KEY `posts_author`",
      "ALTER TABLE `users` MODIFY COLUMN `id` int AUTO_INCREMENT NOT NULL",
      "ALTER TABLE `posts` MODIFY COLUMN `authorId` integer",
      "ALTER TABLE `posts` ADD CONSTRAINT `posts_author` FOREIGN KEY (`authorId`) REFERENCES `users` (`id`)",
    ])
  })

  it("does not put back a foreign key that the plan drops", () => {
    const withKey = {
      users: live.users,
      posts: {
        id: serial().primaryKey(),
        authorId: new ColumnBuilder("bigint unsigned").references("users", "id"),
      },
    }
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables: desired }) })
    const withoutKey = { ...desired, posts: { ...desired.posts, authorId: integer() } }
    expect(
      planMigration(db, withKey, withoutKey, { allowDestructive: true }).steps.map((s) => s.sql),
    ).toEqual([
      "ALTER TABLE `posts` DROP CONSTRAINT `posts_authorId_fkey`",
      "ALTER TABLE `users` MODIFY COLUMN `id` int AUTO_INCREMENT NOT NULL",
      "ALTER TABLE `posts` MODIFY COLUMN `authorId` integer",
    ])
  })

  it("lets postgres change the type of a referenced column", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: desired }) })
    const referenced = {
      users: live.users,
      posts: { id: serial().primaryKey(), authorId: integer().references("users", "id") },
    }
    expect(() => planMigration(db, referenced, desired)).not.toThrow()
  })
})
