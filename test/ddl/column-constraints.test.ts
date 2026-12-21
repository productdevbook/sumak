import { describe, expect, it } from "vitest"

import { compileDDL } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { integer, serial, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { columnConstraintName } from "../../src/utils/constraint-name.ts"

const dialects = {
  pg: () => pgDialect(),
  sqlite: sqliteDialect,
  mysql: () => mysqlDialect(),
  mssql: mssqlDialect,
}

type Name = keyof typeof dialects

function ddl(name: Name, from: Record<string, any>, to: Record<string, any>): string[] {
  const db = sumak({ dialect: dialects[name](), schema: defineSchema({ tables: to }) })
  return diffSchemas(from, to).map((node) => compileDDL(db, node).sql)
}

const users = { id: serial().primaryKey(), email: varchar(50).unique() }
const posts = {
  id: serial().primaryKey(),
  authorId: integer().notNull().references("users", "id").onDelete("CASCADE").onUpdate("SET NULL"),
  age: integer().check("age >= 0"),
}

describe("CREATE TABLE with column-level UNIQUE, CHECK and REFERENCES", () => {
  it("pg keeps them inline", () => {
    expect(ddl("pg", {}, { users, posts })).toEqual([
      'CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "email" varchar(50) UNIQUE)',
      'CREATE TABLE "posts" ("id" serial PRIMARY KEY NOT NULL, "authorId" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE SET NULL, "age" integer CHECK (age >= 0))',
    ])
  })

  it("sqlite keeps them inline", () => {
    expect(ddl("sqlite", {}, { users, posts })).toEqual([
      'CREATE TABLE "users" ("id" integer PRIMARY KEY NOT NULL, "email" varchar(50) UNIQUE)',
      'CREATE TABLE "posts" ("id" integer PRIMARY KEY NOT NULL, "authorId" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE SET NULL, "age" integer CHECK (age >= 0))',
    ])
  })

  it("mysql prints a named table-level FOREIGN KEY and UNIQUE, because it ignores a column-level REFERENCES", () => {
    expect(ddl("mysql", {}, { users, posts })).toEqual([
      "CREATE TABLE `users` (`id` int PRIMARY KEY AUTO_INCREMENT NOT NULL, `email` varchar(50), CONSTRAINT `users_email_key` UNIQUE (`email`))",
      "CREATE TABLE `posts` (`id` int PRIMARY KEY AUTO_INCREMENT NOT NULL, `authorId` integer NOT NULL, `age` integer CONSTRAINT `posts_age_check` CHECK (age >= 0), CONSTRAINT `posts_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE SET NULL)",
    ])
  })

  it("mssql names each one inline", () => {
    expect(ddl("mssql", {}, { users, posts })).toEqual([
      "CREATE TABLE [users] ([id] int PRIMARY KEY IDENTITY(1,1) NOT NULL, [email] nvarchar(50) CONSTRAINT [users_email_key] UNIQUE)",
      "CREATE TABLE [posts] ([id] int PRIMARY KEY IDENTITY(1,1) NOT NULL, [authorId] integer NOT NULL CONSTRAINT [posts_authorId_fkey] REFERENCES [users]([id]) ON DELETE CASCADE ON UPDATE SET NULL, [age] integer CONSTRAINT [posts_age_check] CHECK (age >= 0))",
    ])
  })
})

describe("ADD COLUMN with column-level constraints", () => {
  const before = { users, posts: { id: serial().primaryKey() } }
  const postsAdd = {
    ...posts,
    authorId: integer().references("users", "id").onDelete("CASCADE").onUpdate("SET NULL"),
  }

  it("pg adds the column with its constraints inline", () => {
    expect(ddl("pg", before, { users, posts: postsAdd })).toEqual([
      'ALTER TABLE "posts" ADD COLUMN "authorId" integer REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE SET NULL, ADD COLUMN "age" integer CHECK (age >= 0)',
    ])
  })

  it("mysql adds the foreign key as a constraint of the same ALTER TABLE", () => {
    expect(ddl("mysql", before, { users, posts: postsAdd })).toEqual([
      "ALTER TABLE `posts` ADD COLUMN `authorId` integer, ADD CONSTRAINT `posts_authorId_fkey` FOREIGN KEY (`authorId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE SET NULL, ADD COLUMN `age` integer CONSTRAINT `posts_age_check` CHECK (age >= 0)",
    ])
  })

  it("mssql names the constraints", () => {
    expect(ddl("mssql", before, { users, posts: postsAdd })).toEqual([
      "ALTER TABLE [posts] ADD [authorId] integer CONSTRAINT [posts_authorId_fkey] REFERENCES [users]([id]) ON DELETE CASCADE ON UPDATE SET NULL; ALTER TABLE [posts] ADD [age] integer CONSTRAINT [posts_age_check] CHECK (age >= 0)",
    ])
  })

  it("sqlite adds the column with its constraints inline", () => {
    expect(ddl("sqlite", before, { users, posts: postsAdd })).toEqual([
      'ALTER TABLE "posts" ADD COLUMN "authorId" integer REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE SET NULL; ALTER TABLE "posts" ADD COLUMN "age" integer CHECK (age >= 0)',
    ])
  })
})

describe("a column CHECK with a name of its own", () => {
  const before = { t: { id: integer() } }
  const after = { t: { id: integer(), age: integer().check("age >= 0", { name: "ck_age" }) } }

  it.each<[Name, string, string]>([
    [
      "pg",
      'CREATE TABLE "t" ("id" integer, "age" integer CONSTRAINT "ck_age" CHECK (age >= 0))',
      'ALTER TABLE "t" ADD COLUMN "age" integer CONSTRAINT "ck_age" CHECK (age >= 0)',
    ],
    [
      "sqlite",
      'CREATE TABLE "t" ("id" integer, "age" integer CONSTRAINT "ck_age" CHECK (age >= 0))',
      'ALTER TABLE "t" ADD COLUMN "age" integer CONSTRAINT "ck_age" CHECK (age >= 0)',
    ],
    [
      "mysql",
      "CREATE TABLE `t` (`id` integer, `age` integer CONSTRAINT `ck_age` CHECK (age >= 0))",
      "ALTER TABLE `t` ADD COLUMN `age` integer CONSTRAINT `ck_age` CHECK (age >= 0)",
    ],
    [
      "mssql",
      "CREATE TABLE [t] ([id] integer, [age] integer CONSTRAINT [ck_age] CHECK (age >= 0))",
      "ALTER TABLE [t] ADD [age] integer CONSTRAINT [ck_age] CHECK (age >= 0)",
    ],
  ])("%s prints it", (name, create, add) => {
    expect(ddl(name, {}, after)).toEqual([create])
    expect(ddl(name, before, after)).toEqual([add])
  })

  it("mariadb prints it at table level", () => {
    const db = sumak({
      dialect: mysqlDialect({ flavor: "mariadb" }),
      schema: defineSchema({ tables: after }),
    })
    expect(diffSchemas({}, after).map((node) => compileDDL(db, node).sql)).toEqual([
      "CREATE TABLE `t` (`id` integer, `age` integer, CONSTRAINT `ck_age` CHECK (age >= 0))",
    ])
  })
})

describe("columnConstraintName", () => {
  it("is the name PostgreSQL gives the inline form", () => {
    expect(columnConstraintName("posts", "authorId", "foreign_key")).toBe("posts_authorId_fkey")
    expect(columnConstraintName("users", "email", "unique")).toBe("users_email_key")
    expect(columnConstraintName("posts", "age", "check")).toBe("posts_age_check")
  })

  it("shortens a name that is too long for MySQL, the same way each time", () => {
    const long = columnConstraintName("a".repeat(40), "b".repeat(40), "unique")
    expect(long).toHaveLength(63)
    expect(columnConstraintName("a".repeat(40), "b".repeat(40), "unique")).toBe(long)
    expect(columnConstraintName("a".repeat(40), "c".repeat(40), "unique")).not.toBe(long)
  })
})
