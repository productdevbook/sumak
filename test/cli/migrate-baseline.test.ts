import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { SchemaSource } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { MigrationHistoryError } from "../../src/migrate/file-errors.ts"
import { text } from "../../src/schema/column.ts"
import {
  migrationsHarness,
  openSqlite,
  posts,
  rejection,
  sqliteTables,
} from "./migrations-harness.ts"
import type { Database } from "./migrations-harness.ts"

const h = migrationsHarness(vi)
const FILE = "20261218143000_baseline.sql"
let db: Database
beforeEach(() => {
  db = openSqlite()
})
afterEach(() => db.close())

const live = (schema: SchemaSource, on: Database = db) =>
  h.config("sqlite", schema, () => betterSqlite3Driver(on))
const populate = (on: Database): void =>
  on.exec(
    'CREATE TABLE "posts" ("id" integer PRIMARY KEY NOT NULL, "title" text NOT NULL); INSERT INTO posts VALUES (1, \'a\')',
  )
const history = (on: Database = db) =>
  on
    .prepare(
      "SELECT id, name, statements_applied AS done, applied_at IS NOT NULL AS complete FROM sumak_migrations ORDER BY id",
    )
    .all()

describe("sumak migrate baseline", () => {
  it("writes the first file from the schema and records it without running it", async () => {
    populate(db)
    expect(await h.run(live(posts()), "baseline")).toBe(0)
    expect(h.stdout).toBe("1 applied\n")
    expect(h.files()).toEqual([FILE])
    expect(h.read(FILE)).toMatch(/^-- sumak:baseline\n-- sumak:statement\nCREATE TABLE "posts" \(/)
    expect(h.snapshots()).toEqual(["20261218143000.snapshot.json"])
    expect(JSON.parse(h.read("meta/20261218143000.snapshot.json")).parent).toBeNull()
    expect(h.read("sumak.sum")).toContain(FILE)
    expect(history()).toEqual([{ id: "20261218143000", name: FILE, done: 1, complete: 1 }])
    expect(db.prepare("SELECT * FROM posts").all()).toEqual([{ id: 1, title: "a" }])
  })

  it("leaves an empty plan, and the next migration follows it", async () => {
    populate(db)
    await h.run(live(posts()), "baseline")
    expect(await h.run(live(posts()), "plan")).toBe(0)
    expect(h.stdout).toBe("-- no changes\n")
    await h.run(live(posts()), "up")
    expect(h.stdout).toBe("0 applied\n")

    await h.generate(live(posts({ body: text() })), "add_body")
    await h.run(live(posts({ body: text() })), "up")
    expect(h.stdout).toBe("1 applied\n")
    expect(db.prepare("SELECT * FROM posts").all()).toEqual([{ id: 1, title: "a", body: null }])
  })

  it("does nothing the second time", async () => {
    populate(db)
    await h.run(live(posts()), "baseline")
    const before = [h.read(FILE), h.read("sumak.sum"), history()]
    expect(await h.run(live(posts()), "baseline")).toBe(0)
    expect(h.stdout).toBe("0 applied\n")
    expect([h.read(FILE), h.read("sumak.sum"), history()]).toEqual(before)
  })

  it("refuses a database that is not the schema, with the plan, and writes nothing", async () => {
    populate(db)
    const error = await rejection(h.run(live(posts({ body: text() })), "baseline"))
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toContain("nothing was written")
    expect(h.stdout).toBe('-- alter_table\nALTER TABLE "posts" ADD COLUMN "body" text;\n\n')
    expect(h.files()).toEqual([])
    expect(sqliteTables(db)).toEqual(["posts"])
  })

  it("refuses a database with a table the schema lacks", async () => {
    populate(db)
    db.exec("CREATE TABLE hand (id integer)")
    expect(await rejection(h.run(live(posts()), "baseline"))).toBeInstanceOf(CliError)
    expect(h.stdout).toContain('DROP TABLE IF EXISTS "hand";')
    expect(h.files()).toEqual([])
  })

  it("records the file in another environment, also when newer files wait", async () => {
    populate(db)
    await h.run(live(posts()), "baseline")
    await h.generate(live(posts({ body: text() })), "add_body")

    const staging = openSqlite()
    try {
      populate(staging)
      expect(await h.run(live(posts(), staging), "baseline")).toBe(0)
      expect(h.stdout).toBe("1 applied\n")
      expect(history(staging)).toEqual([{ id: "20261218143000", name: FILE, done: 1, complete: 1 }])
      await h.run(live(posts(), staging), "up")
      expect(h.stdout).toBe("1 applied\n")
    } finally {
      staging.close()
    }
  })

  it("sends an empty database to migrate up, which runs the file", async () => {
    populate(db)
    await h.run(live(posts()), "baseline")
    const fresh = openSqlite()
    try {
      expect((await rejection(h.run(live(posts(), fresh), "baseline"))).message).toContain(
        "use sumak migrate up",
      )
      await h.run(live(posts(), fresh), "up")
      expect(h.stdout).toBe("1 applied\n")
      expect(sqliteTables(fresh)).toEqual(["posts", "sumak_migrations"])
    } finally {
      fresh.close()
    }
  })

  it("does not take a database with only excluded tables for a populated one", async () => {
    populate(db)
    await h.run(live(posts()), "baseline")
    const fresh = openSqlite()
    try {
      fresh.exec("CREATE TABLE other_svc_a (id integer)")
      const config = { ...live(posts(), fresh), migrate: { exclude: ["other_svc_*"] } }
      expect((await rejection(h.run(config, "baseline"))).message).toContain("use sumak migrate up")
      await h.run(config, "up")
      expect(await h.run(config, "check", { against: "live" })).toBe(0)
    } finally {
      fresh.close()
    }
  })

  it("does not take an empty history table for a populated database", async () => {
    populate(db)
    await h.run(live(posts()), "baseline")
    const fresh = openSqlite()
    try {
      fresh.exec(
        "CREATE TABLE sumak_migrations (id text PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, statements_applied integer NOT NULL, applied_at text, duration_ms integer)",
      )
      expect((await rejection(h.run(live(posts(), fresh), "baseline"))).message).toContain(
        "use sumak migrate up",
      )
      expect(history(fresh)).toEqual([])
    } finally {
      fresh.close()
    }
  })

  it("refuses a directory whose first file is no baseline", async () => {
    await h.generate(live(posts()), "add_posts")
    expect((await rejection(h.run(live(posts()), "baseline"))).message).toContain(
      "20261218143000_add_posts.sql is the first migration file and no baseline",
    )
  })

  it("refuses a database whose migrations have no file here", async () => {
    await h.generate(live(posts()), "add_posts")
    await h.run(live(posts()), "up")
    h.remove("20261218143000_add_posts.sql")
    h.remove("sumak.sum")
    h.remove("meta/20261218143000.snapshot.json")
    expect(await rejection(h.run(live(posts()), "baseline"))).toBeInstanceOf(MigrationHistoryError)
    expect(h.files()).toEqual([])
  })
})
