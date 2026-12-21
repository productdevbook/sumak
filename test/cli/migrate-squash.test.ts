import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { SchemaSource } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { introspectSqlite } from "../../src/introspect/sqlite.ts"
import { MigrationHistoryError } from "../../src/migrate/file-errors.ts"
import { integer, text } from "../../src/schema/column.ts"
import { migrationsHarness, openSqlite, posts, rejection } from "./migrations-harness.ts"
import type { Database } from "./migrations-harness.ts"

const h = migrationsHarness(vi)
const [A, B, C] = ["20261218143000", "20261218143001", "20261218143002"]
const FILE = `${B}_baseline.sql`
const one = posts()
const two = posts({ body: text() })
const three = posts({ body: text(), views: integer().notNull().defaultTo(0) })

let db: Database
beforeEach(() => {
  db = openSqlite()
})
afterEach(() => db.close())

const live = (schema: SchemaSource, on: Database = db) =>
  h.config("sqlite", schema, () => betterSqlite3Driver(on))
const offlineOf = (schema: SchemaSource) => h.config("sqlite", schema)
const squash = (flags: Record<string, string | boolean> = {}) =>
  h.run(offlineOf(three), "squash", { through: B, ...flags })
const up = (on: Database = db) => h.run(live(three, on), "up")
const history = (on: Database = db) =>
  on
    .prepare(
      "SELECT name, statements_applied AS done, applied_at IS NOT NULL AS complete FROM sumak_migrations ORDER BY id",
    )
    .all()

const generateAll = async (): Promise<void> => {
  await h.generate(offlineOf(one), "add_posts")
  await h.generate(offlineOf(two), "add_body")
  await h.generate(offlineOf(three), "add_views")
}

describe("sumak migrate squash", () => {
  it("puts one baseline in the place of the files, without a database", async () => {
    await generateAll()
    expect(await squash()).toBe(0)
    expect(h.files()).toEqual([FILE, `${C}_add_views.sql`])
    expect(h.snapshots()).toEqual([`${B}.snapshot.json`, `${C}.snapshot.json`])
    const file = h.read(FILE)
    expect(file.split("\n").slice(0, 3)).toEqual([
      "-- sumak:baseline",
      `-- sumak:replaces ${A} ${B}`,
      "-- sumak:statement",
    ])
    expect(file).toContain('"body" text')
    expect(file).not.toContain('"views"')
    const snapshot = JSON.parse(h.read(`meta/${B}.snapshot.json`))
    expect(snapshot.parent).toBeNull()
    expect(Object.keys(snapshot.files)).toEqual([FILE])
    expect(JSON.parse(h.read(`meta/${C}.snapshot.json`)).parent).toBe(B)
    expect(await h.run(offlineOf(three), "check")).toBe(0)
    expect(h.stdout).toBe("2 checked\n")
  })

  it("updates the history of a database that has them all, and runs nothing", async () => {
    await generateAll()
    await up()
    db.exec("INSERT INTO posts (id, title) VALUES (1, 'a')")
    await squash()
    expect(await h.run(live(three), "status")).toBe(0)
    expect(h.stdout).toBe(`applied ${FILE}\napplied ${C}_add_views.sql\n`)
    expect(await up()).toBe(0)
    expect(h.stdout).toBe("0 applied\n")
    expect(history()).toEqual([
      { name: FILE, done: 1, complete: 1 },
      { name: `${C}_add_views.sql`, done: 1, complete: 1 },
    ])
    expect(db.prepare("SELECT id FROM posts").all()).toEqual([{ id: 1 }])
    await up()
    expect(h.stdout).toBe("0 applied\n")
  })

  it("then applies the file after them to a database that only waits for it", async () => {
    await h.generate(live(one), "add_posts")
    await h.generate(live(two), "add_body")
    await up()
    await h.generate(live(three), "add_views")
    await squash()
    expect(await h.run(live(three), "verify")).toBe(0)
    expect(h.stdout).toBe("1 rehearsed\n")
    await up()
    expect(h.stdout).toBe("1 applied\n")
    expect(history()).toHaveLength(2)
  })

  it("makes a fresh database that is the one the whole history made", async () => {
    await generateAll()
    await up()
    await squash()
    const fresh = openSqlite()
    try {
      await up(fresh)
      expect(h.stdout).toBe("2 applied\n")
      expect(await introspectSqlite(betterSqlite3Driver(fresh))).toEqual(
        await introspectSqlite(betterSqlite3Driver(db)),
      )
    } finally {
      fresh.close()
    }
  })

  it("stops on a database that has only part of them", async () => {
    await h.generate(live(one), "add_posts")
    await up()
    await h.generate(live(two), "add_body")
    await squash()
    const error = await rejection(up())
    expect(error).toBeInstanceOf(MigrationHistoryError)
    expect(error.message).toBe(
      `the database has only part of the migrations ${FILE} replaces; deploy the files from before the squash first`,
    )
    expect(history()).toEqual([{ name: `${A}_add_posts.sql`, done: 1, complete: 1 }])
  })

  it("stops at a file written or edited by hand, and changes nothing", async () => {
    await h.generate(offlineOf(one), "add_posts")
    h.write(
      `${A}_add_posts.sql`,
      `${h.read(`${A}_add_posts.sql`)}INSERT INTO posts VALUES (1, 'a');\n`,
    )
    h.write("20261218000000_first.sql", "CREATE TABLE hand (id integer);\n")
    await h.run(offlineOf(three), "hash")
    await h.generate(offlineOf(two), "add_body")
    const before = [h.files(), h.snapshots(), h.read("sumak.sum")]
    const error = await rejection(squash())
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toContain(
      `--drop-manual to leave their own statements out:\n  - 20261218000000_first.sql\n  - ${A}_add_posts.sql`,
    )
    expect([h.files(), h.snapshots(), h.read("sumak.sum")]).toEqual(before)

    expect(await squash({ "drop-manual": true })).toBe(0)
    expect(h.files()).toEqual([FILE])
    expect(h.read(FILE)).not.toContain("INSERT INTO posts")
    expect(h.read(FILE)).toContain(`-- sumak:replaces 20261218000000 ${A} ${B}\n`)
  })

  it("squashes again on top of a baseline", async () => {
    await generateAll()
    await up()
    await squash()
    await up()
    expect(await squash({ through: C })).toBe(0)
    expect(h.files()).toEqual([`${C}_baseline.sql`])
    await up()
    expect(h.stdout).toBe("0 applied\n")
    expect(history()).toEqual([{ name: `${C}_baseline.sql`, done: 1, complete: 1 }])
  })

  it("brings a database along that has seen neither of two squashes", async () => {
    await generateAll()
    await up()
    await squash()
    await squash({ through: C })
    expect(h.read(`${C}_baseline.sql`)).toContain(`-- sumak:replaces ${A} ${B} ${C}\n`)
    await up()
    expect(h.stdout).toBe("0 applied\n")
    expect(history()).toEqual([{ name: `${C}_baseline.sql`, done: 1, complete: 1 }])
  })

  it("stops after two squashes on a database that has only part of the files", async () => {
    await h.generate(live(one), "add_posts")
    await h.generate(live(two), "add_body")
    await up()
    await h.generate(live(three), "add_views")
    await squash()
    await squash({ through: C })
    const message = `the database has only part of the migrations ${C}_baseline.sql replaces; deploy the files from before the squash first`
    expect((await rejection(up())).message).toBe(message)
    db.exec(`DELETE FROM sumak_migrations WHERE id = '${B}'`)
    expect((await rejection(up())).message).toBe(message)
  })

  it("has nothing to do for one file", async () => {
    await generateAll()
    expect(await squash({ through: A })).toBe(0)
    expect(h.stdout).toBe("no changes\n")
    expect(h.files()).toHaveLength(3)
  })

  it("needs an id that has a snapshot", async () => {
    await generateAll()
    expect((await rejection(h.run(offlineOf(three), "squash"))).message).toContain("--through <id>")
    expect((await rejection(squash({ through: "x" }))).message).toContain("--through <id>")
    expect((await rejection(squash({ through: "20261218143009" }))).message).toBe(
      `20261218143009 has no snapshot to write a baseline from; these have: ${A}, ${B}, ${C}`,
    )
  })
})
