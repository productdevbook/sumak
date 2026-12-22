import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { CliEnvironment } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { MigrationHistoryError } from "../../src/migrate/file-errors.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { AnySchema } from "./cli-config.ts"
import {
  migrationsHarness,
  openSqlite,
  posts,
  rejection,
  sqliteTables,
} from "./migrations-harness.ts"
import type { Database } from "./migrations-harness.ts"

const h = migrationsHarness(vi)
let db: Database
beforeEach(() => {
  db = openSqlite()
})
afterEach(() => db.close())

const live = (schema: AnySchema, extra: CliEnvironment = {}) =>
  h.config("sqlite", schema, () => betterSqlite3Driver(db), extra)

describe("sumak migrate verify on SQLite", () => {
  it("runs the pending files in one transaction and leaves nothing", async () => {
    await h.generate(live(posts()), "add_posts")
    await h.generate(live(posts({ body: text() })), "add_body")
    expect(await h.run(live(posts()), "verify")).toBe(0)
    expect(h.stdout).toBe("2 rehearsed\n")
    expect(h.stderr).toBe("20261218143000_add_posts.sql\n20261218143001_add_body.sql\n")
    expect(sqliteTables(db)).toEqual([])
  })

  it("rehearses only what is pending, and records nothing", async () => {
    await h.generate(live(posts()), "add_posts")
    await h.run(live(posts()), "up")
    await h.generate(live(posts({ body: text() })), "add_body")
    expect(await h.run(live(posts()), "verify")).toBe(0)
    expect(h.stderr).toBe("20261218143001_add_body.sql\n")
    expect(db.prepare("SELECT id FROM sumak_migrations").all()).toEqual([{ id: "20261218143000" }])
  })

  it("prints the file, the statement and the message of one that fails", async () => {
    await h.generate(live(posts()), "add_posts")
    h.write(
      "20261218143001_bad.sql",
      "CREATE TABLE ok (id integer);\nINSERT INTO nowhere VALUES (1);\n",
    )
    h.write("20261218143002_after.sql", "CREATE TABLE after (id integer);\n")
    await h.run(live(posts()), "hash")
    expect(await h.run(live(posts()), "verify")).toBe(1)
    expect(h.stdout).toBe("")
    expect(h.stderr).toContain("20261218143000_add_posts.sql\n")
    expect(h.stderr).toContain(
      "error: step 2/2 of 20261218143001_bad.sql failed: INSERT INTO nowhere VALUES (1);",
    )
    expect(h.stderr).toContain("no such table: nowhere")
    expect(sqliteTables(db)).toEqual([])
  })

  it("stops at a file without a transaction and names what it left out", async () => {
    await h.generate(live(posts()), "add_posts")
    h.write("20261218143001_alone.sql", "-- sumak:transaction none\nVACUUM;\n")
    h.write("20261218143002_after.sql", "CREATE TABLE after (id integer);\n")
    await h.run(live(posts()), "hash")
    const config = live(posts(), { migrate: { lock: false } })
    expect(await h.run(config, "verify")).toBe(0)
    expect(h.stdout).toBe("1 rehearsed\n")
    expect(h.stderr).toContain(
      "not rehearsed: 20261218143001_alone.sql, 20261218143002_after.sql\n",
    )
  })

  it("stops at a file that would commit the rehearsal", async () => {
    await h.generate(live(posts()), "add_posts")
    h.write("20261218143001_commits.sql", "CREATE TABLE kept (id integer);\nCOMMIT;\nBEGIN;\n")
    await h.run(live(posts()), "hash")
    expect(await h.run(live(posts()), "verify")).toBe(0)
    expect(h.stdout).toBe("1 rehearsed\n")
    expect(h.stderr).toContain("not rehearsed: 20261218143001_commits.sql\n")
    expect(sqliteTables(db)).toEqual([])
  })

  it("rehearses a table rebuild, and turns foreign keys on again", async () => {
    db.exec("PRAGMA foreign_keys = ON")
    await h.generate(live(posts()), "add_posts")
    await h.run(live(posts()), "up")
    db.exec("INSERT INTO posts VALUES (1, 'a')")
    const next = posts({ title: text().notNull().defaultTo("none") })
    await h.generate(live(next), "title_default")
    expect(h.read("20261218143001_title_default.sql")).toContain("-- sumak:rebuild")
    expect(await h.run(live(next), "verify")).toBe(0)
    expect(db.prepare("PRAGMA foreign_keys").all()).toEqual([{ foreign_keys: 1 }])
    expect(db.prepare("SELECT * FROM posts").all()).toEqual([{ id: 1, title: "a" }])
    expect(() => db.exec("INSERT INTO posts (id) VALUES (2)")).toThrow()
  })

  it("counts the rows a generated rebuild would fail on", async () => {
    const before = posts({ title: text() })
    await h.generate(live(before), "add_posts")
    await h.run(live(before), "up")
    db.exec("INSERT INTO posts VALUES (1, NULL), (2, 'b')")
    await h.generate(live(posts()), "title_required")
    expect(await h.run(live(posts()), "verify")).toBe(1)
    expect(h.stderr).toBe(
      "error: 20261218143001_title_required.sql: cannot make posts.title NOT NULL: 1 row has a NULL in it. Nothing was changed; fill it first.\n",
    )
    expect(db.prepare("SELECT * FROM posts ORDER BY id").all()).toEqual([
      { id: 1, title: null },
      { id: 2, title: "b" },
    ])
  })

  it("finds a broken key of a plain file that is rehearsed beside a rebuild", async () => {
    db.exec("PRAGMA foreign_keys = ON")
    await h.generate(live(posts()), "add_posts")
    await h.generate(live(posts({ title: text().notNull().defaultTo("none") })), "title_default")
    h.write(
      "20261218143002_child.sql",
      "CREATE TABLE child (post_id integer REFERENCES posts (id));\nINSERT INTO child VALUES (7);\n",
    )
    await h.run(live(posts()), "hash")
    expect(await h.run(live(posts()), "verify")).toBe(1)
    expect(h.stderr).toContain("error: 20261218143002_child.sql: ")
  })

  it("refuses what up refuses", async () => {
    await h.generate(live(posts()), "add_posts")
    await h.run(live(posts()), "up")
    h.write("20261218000000_old.sql", "SELECT 1;\n")
    await h.run(live(posts()), "hash")
    expect(await rejection(h.run(live(posts()), "verify"))).toBeInstanceOf(MigrationHistoryError)
  })

  it("needs a file", async () => {
    expect((await rejection(h.run(live(posts()), "verify"))).message).toContain(
      "no migration files in",
    )
  })
})

it("cannot rehearse on MySQL, and opens no database to say so", async () => {
  const config = h.config("mysql", posts())
  await h.generate(config, "add_posts")
  const error = await rejection(h.run(config, "verify"))
  expect(error).toBeInstanceOf(CliError)
  expect(error.message).toBe("cannot rehearse: mysql DDL commits")
})

describe("sumak migrate verify --shadow", () => {
  let shadow: Database
  beforeEach(() => {
    shadow = openSqlite()
  })
  afterEach(() => shadow.close())

  const config = (schema: AnySchema) =>
    h.config("sqlite", schema, undefined, {
      migrate: { shadow: () => betterSqlite3Driver(shadow) },
    })
  const verify = (schema: AnySchema) => h.run(config(schema), "verify", { shadow: true })

  it("applies every file there and compares the result with the schema", async () => {
    await h.generate(config(posts()), "add_posts")
    await h.generate(config(posts({ body: text() })), "add_body")
    expect(await verify(posts({ body: text() }))).toBe(0)
    expect(h.stdout).toBe("2 rehearsed\n")
    expect(sqliteTables(shadow)).toEqual(["posts", "sumak_migrations"])
  })

  it("is 2 with the steps when the files do not make the schema", async () => {
    await h.generate(config(posts()), "add_posts")
    h.write("20261218143001_hand.sql", "ALTER TABLE posts DROP COLUMN title;\n")
    await h.run(config(posts()), "hash")
    expect(await verify(posts({ body: text() }))).toBe(2)
    expect(h.stdout).toContain("title")

    shadow.close()
    shadow = openSqlite()
    h.remove("20261218143001_hand.sql")
    await h.run(config(posts()), "hash")
    expect(await verify(posts({ body: text() }))).toBe(2)
    expect(h.stdout).toBe('-- alter_table\nALTER TABLE "posts" ADD COLUMN "body" text;\n\n')
  })

  it("refuses a database that has a table, and leaves it", async () => {
    await h.generate(config(posts()), "add_posts")
    shadow.exec("CREATE TABLE precious (id integer)")
    const error = await rejection(verify(posts()))
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toContain('the shadow database has the table "precious"')
    expect(sqliteTables(shadow)).toEqual(["precious"])
  })

  it("is 1 with the statement of a file that fails", async () => {
    h.write("20261218143000_bad.sql", "SELEC 1;\n")
    await h.run(config(posts()), "hash")
    expect(await verify(posts())).toBe(1)
    expect(h.stderr).toContain("error: step 1/1 of 20261218143000_bad.sql failed: SELEC 1;")
  })

  it("names the setting it needs", async () => {
    await h.generate(config(posts()), "add_posts")
    const error = await rejection(h.run(live(posts()), "verify", { shadow: true }))
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toContain("migrate.shadow")
  })

  it("compares the kinds the schema declares", async () => {
    const schema = defineSchema({ tables: { n: { id: integer().primaryKey() } } })
    await h.generate(config(schema), "n")
    expect(await verify(schema)).toBe(0)
  })
})
