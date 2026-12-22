import { writeFileSync } from "node:fs"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CliError } from "../../src/cli/errors.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { MigrationChecksumError } from "../../src/migrate/file-errors.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { defineTable } from "../../src/schema/table.ts"
import { ROOT } from "./cli-config.ts"
import type { AnySchema } from "./cli-config.ts"
import { migrationsHarness, openSqlite, posts, rejection } from "./migrations-harness.ts"
import type { Database } from "./migrations-harness.ts"

const h = migrationsHarness(vi)

describe("sumak migrate check without a database", () => {
  it("is 0 when the newest snapshot is the schema", async () => {
    await h.generate(h.config("pg", posts()), "add_posts")
    await h.generate(h.config("pg", posts({ body: text() })), "add_body")
    expect(await h.run(h.config("pg", posts({ body: text() })), "check")).toBe(0)
    expect(h.stdout).toBe("2 checked\n")
  })

  it("is 2 when generate was forgotten, prints the steps and writes nothing", async () => {
    await h.generate(h.config("pg", posts()), "add_posts")
    expect(await h.run(h.config("pg", posts({ body: text() })), "check")).toBe(2)
    expect(h.stdout).toBe('-- alter_table\nALTER TABLE "posts" ADD COLUMN "body" text;\n\n')
    expect(h.stderr).toContain("sumak migrate generate --name <name>")
    expect(h.files()).toEqual(["20261218143000_add_posts.sql"])
  })

  it("is 2 with no migration file at all", async () => {
    expect(await h.run(h.config("sqlite", posts()), "check")).toBe(2)
    expect(h.stdout).toContain('CREATE TABLE "posts"')
  })

  it("is 2 for a change generate would refuse, and says why", async () => {
    await h.generate(h.config("pg", posts()), "add_posts")
    expect(await h.run(h.config("pg", posts({ slug: text().notNull() })), "check")).toBe(2)
    expect(h.stdout).toContain('-- "posts"."slug" is NOT NULL with no default')

    const make = (values: [string, ...string[]]) => {
      const mood = namedEnum("mood", values)
      return defineSchema({
        enums: [mood],
        tables: {
          posts: { id: integer().primaryKey(), title: text().notNull(), m: mood.column() },
        },
      })
    }
    await h.generate(h.config("pg", make(["a", "b"])), "add_mood")
    expect(await h.run(h.config("pg", make(["a"])), "check")).toBe(2)
    expect(h.stdout).toMatch(/^-- .*mood/)
  })

  it("fails on a file that is not the one of sumak.sum, before it looks at the schema", async () => {
    await h.generate(h.config("pg", posts()), "add_posts")
    h.write("20261218143000_add_posts.sql", "SELECT 1;\n")
    expect(await rejection(h.run(h.config("pg", posts({ a: text() })), "check"))).toBeInstanceOf(
      MigrationChecksumError,
    )
  })

  it("exits 0, 2 and 1 from the command line", async () => {
    await h.generate(h.config("pg", posts()), "add_posts")
    const path = h.path("sumak.config.mjs")
    const configure = (extra: string): void =>
      writeFileSync(
        path,
        `import { defineSchema } from "${ROOT}/src/schema/define-schema.ts"
import { integer, text } from "${ROOT}/src/schema/column.ts"
import { pgDialect } from "${ROOT}/src/dialect/pg.ts"
import { sumak } from "${ROOT}/src/sumak.ts"
const schema = defineSchema({
  tables: { posts: { id: integer().primaryKey(), title: text().notNull() ${extra} } },
})
export default {
  db: sumak({ dialect: pgDialect(), schema }),
  migrations: ${JSON.stringify(h.dir)},
}`,
      )
    configure("")
    expect(await h.cli(["migrate", "check", "--config", path])).toBe(0)
    h.write("20261218143001_seed.sql", "SELECT 1;\n")
    expect(await h.cli(["migrate", "check", "--config", path])).toBe(1)
    expect(h.stderr).toContain("error: checksum mismatch: 20261218143001_seed.sql")
    h.remove("20261218143001_seed.sql")
    const other = h.path("other.config.mjs")
    configure(", body: text()")
    writeFileSync(other, h.read("sumak.config.mjs"))
    expect(await h.cli(["migrate", "check", "--config", other])).toBe(2)
  })

  it("takes only live after --against", async () => {
    const error = await rejection(h.run(h.config("pg", posts()), "check", { against: "prod" }))
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toBe('--against takes live, not "prod"')
  })
})

describe("sumak migrate check --against live on SQLite", () => {
  let db: Database
  beforeEach(() => {
    db = openSqlite()
  })
  afterEach(() => db.close())

  const live = (schema: AnySchema) => h.config("sqlite", schema, () => betterSqlite3Driver(db))
  const against = (schema: AnySchema) => h.run(live(schema), "check", { against: "live" })
  const indexed = defineSchema({
    tables: {
      posts: defineTable(
        "posts",
        { id: integer().primaryKey(), title: text().notNull(), n: integer().defaultTo(1) },
        { indexes: [{ name: "ix_title", columns: ["title"] }] },
      ),
    },
  })
  const applied = async (schema: AnySchema): Promise<void> => {
    await h.generate(live(schema), "first")
    await h.run(live(schema), "up")
  }

  it("is 0 for a database nobody changed, also when the schema has moved on", async () => {
    await applied(indexed)
    expect(await against(indexed)).toBe(0)
    expect(h.stdout).toBe("1 checked\n")
    expect(await against(posts())).toBe(0)
  })

  it("lists what was made by hand", async () => {
    await applied(indexed)
    db.exec("CREATE INDEX ix_x ON posts (n)")
    db.exec("CREATE TABLE hand (id integer)")
    db.exec("ALTER TABLE posts ADD COLUMN extra text")
    expect(await against(indexed)).toBe(2)
    expect(h.stdout.trimEnd().split("\n").sort()).toEqual([
      "column posts.extra exists only in live",
      "index ix_x exists only in live",
      "table hand exists only in live",
    ])
  })

  it("lists what was dropped by hand", async () => {
    await applied(indexed)
    db.exec("DROP INDEX ix_title")
    db.exec("ALTER TABLE posts DROP COLUMN title")
    expect(await against(indexed)).toBe(2)
    expect(h.stdout.trimEnd().split("\n").sort()).toEqual([
      "column posts.title is missing in live",
      "index ix_title is missing in live",
    ])

    db.exec("DROP TABLE posts")
    db.exec("CREATE TABLE hand (id integer)")
    expect(await against(indexed)).toBe(2)
    expect(h.stdout.trimEnd().split("\n").sort()).toEqual([
      "table hand exists only in live",
      "table posts is missing in live",
    ])
  })

  it("prints the SQL that restores what was changed by hand", async () => {
    await applied(indexed)
    db.exec("DROP INDEX ix_title")
    db.exec("CREATE UNIQUE INDEX ix_title ON posts (title)")
    expect(await against(indexed)).toBe(2)
    expect(h.stdout).toBe(
      'DROP INDEX IF EXISTS "ix_title";\nCREATE INDEX "ix_title" ON "posts" ("title");\n',
    )
  })

  it("fails with a pending file, naming it", async () => {
    await applied(posts())
    await h.generate(live(posts({ body: text() })), "add_body")
    const error = await rejection(against(posts({ body: text() })))
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toContain("  - pending 20261218143001_add_body.sql")
  })

  it("fails without a snapshot to compare with", async () => {
    h.write("20261218143000_hand.sql", "CREATE TABLE posts (id integer);\n")
    await h.run(live(posts()), "hash")
    await h.run(live(posts()), "up")
    expect((await rejection(against(posts()))).message).toContain("no snapshot")
  })
})
