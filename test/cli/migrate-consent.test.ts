import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { Flags } from "../../src/cli/args.ts"
import type { CliEnvironment } from "../../src/cli/config.ts"
import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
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
let db: Database

beforeEach(() => {
  db = openSqlite()
  db.exec(`CREATE TABLE orders (id integer);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 18402)
    INSERT INTO orders SELECT i FROM n`)
})

afterEach(() => db.close())

const live = (
  schema = posts(),
  extra: CliEnvironment = {},
  driver: () => Driver = () => betterSqlite3Driver(db),
): CliEnvironment => h.config("sqlite", schema, driver, extra)

const SUMMARY = "2 statements: 1 drop_table, 1 create_table; 1 destructive\n"
const LOSES = { "allow-destructive": true }

describe("the summary of sumak migrate plan", () => {
  it("marks what loses data and counts its rows", async () => {
    expect(await h.run(live(), "plan")).toBe(0)
    expect(h.stdout).toMatch(
      /^-- drop_table \[destructive\]\nDROP TABLE IF EXISTS "orders";\n\n-- create_table\nCREATE TABLE "posts" .*;\n\n$/,
    )
    expect(h.stderr).toContain(`drop table orders: 18,402 rows\n${SUMMARY}`)
  })

  it("--json has the counts with their step, and nothing else on stdout", async () => {
    await h.run(live(), "plan", { json: true })
    const { steps } = JSON.parse(h.stdout) as { steps: Record<string, unknown>[] }
    expect(steps[0]).toEqual({
      sql: 'DROP TABLE IF EXISTS "orders"',
      kind: "drop_table",
      destructive: true,
      drops: [{ object: "orders", rows: 18402 }],
    })
    expect(steps[1]).not.toHaveProperty("drops")
  })

  it("says how many rows of a dropped column have a value", async () => {
    db.exec("DROP TABLE orders")
    await h.run(live(posts({ nick: text() })), "push")
    db.exec("INSERT INTO posts VALUES (1, 'a', 'x'), (2, 'b', NULL), (3, 'c', 'z')")
    await h.run(live(), "plan", { json: true })
    expect(h.stderr).toContain("drop column posts.nick: 3 rows, 2 not null\n")
    const { steps } = JSON.parse(h.stdout) as { steps: { drops?: unknown[] }[] }
    expect(steps.flatMap((s) => s.drops ?? [])).toEqual([
      { object: "posts.nick", rows: 3, filled: 2 },
    ])
  })

  it("goes on when the rows cannot be counted", async () => {
    const blind = (): Driver => {
      const inner = betterSqlite3Driver(db)
      return {
        ...inner,
        query: async (sql, params, options) => {
          if (sql.includes("AS total")) throw new Error("no permission\nfor you")
          return inner.query(sql, params, options)
        },
      }
    }
    await h.run(live(posts(), {}, blind), "plan", { json: true })
    expect(h.stderr).toContain("drop table orders: row count unknown (no permission)\n")
    expect(JSON.parse(h.stdout).steps[0].drops).toEqual([{ object: "orders", rows: null }])
    const push = h.run(live(posts(), {}, blind), "push", LOSES, { isTTY: true, answers: ["y"] })
    expect(await push).toBe(0)
    expect(sqliteTables(db)).toEqual(["posts"])
  })
})

describe("sumak migrate push with a statement that loses data", () => {
  const push = (flags: Flags = LOSES, over: Parameters<typeof h.run>[3] = {}) =>
    h.run(live(), "push", flags, over)

  it("shows the statements, asks on a terminal and applies them on y or yes", async () => {
    expect(await push(LOSES, { isTTY: true, answers: ["Yes"], env: { NO_COLOR: "1" } })).toBe(0)
    expect(h.stderr).toMatch(
      /1\. DROP TABLE IF EXISTS "orders" \[destructive\]\n2\. CREATE TABLE "posts" .*\ndrop table orders: 18,402 rows\n2 statements: /,
    )
    expect(h.questions).toEqual(["Apply 2 statements (1 destructive)? [y/N] "])
    expect(h.stderr.endsWith("applied 2 step(s)\n")).toBe(true)
    expect(sqliteTables(db)).toEqual(["posts"])
  })

  it.each(["", "n", "yep"])("applies nothing for the answer %j", async (answer) => {
    const error = await rejection(push(LOSES, { isTTY: true, answers: [answer] }))
    expect(error.message).toBe("nothing was applied")
    expect(sqliteTables(db)).toEqual(["orders"])
  })

  it("is refused without a terminal, and --yes applies it there", async () => {
    const error = await rejection(push())
    expect(error.message).toBe("1 destructive statement; pass --yes to apply it without a terminal")
    expect(h.questions).toEqual([])
    expect(sqliteTables(db)).toEqual(["orders"])

    expect(await push({ ...LOSES, yes: true })).toBe(0)
    expect(h.stderr).toContain("drop table orders: 18,402 rows\n")
    expect(sqliteTables(db)).toEqual(["posts"])
  })

  it("--yes does not stand in for --allow-destructive", async () => {
    const error = await rejection(push({ yes: true }))
    expect(error.message).toContain("Pass --allow-destructive to drop them:\n  - table orders")
    expect(sqliteTables(db)).toEqual(["orders"])
  })

  it("counts before the transaction opens", async () => {
    const at: boolean[] = []
    const state = db as Database & { readonly inTransaction: boolean }
    const prepare = db.prepare.bind(db)
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("AS total")) at.push(state.inTransaction)
      return prepare(sql)
    })
    await push({ ...LOSES, yes: true })
    expect(at).toEqual([false])
  })

  it("asks without the lock, and only when there is something to ask", async () => {
    const events: string[] = []
    const lock = {
      acquire: () => void events.push("acquire"),
      release: () => void events.push("release"),
    }
    const run = (flags: Flags) =>
      h.run(live(posts(), { migrate: { lock } }), "push", flags, {
        isTTY: true,
        answers: ["y"],
        onQuestion: () => events.push("ask"),
      })
    await run(LOSES)
    expect(events).toEqual(["acquire", "release", "ask", "acquire", "release"])

    events.length = 0
    db.exec("DROP TABLE posts")
    await run({})
    db.exec("CREATE TABLE orders (id integer)")
    await run({ ...LOSES, yes: true })
    expect(events).toEqual(["acquire", "release", "acquire", "release"])
  })

  it("applies nothing when the database changed while it waited", async () => {
    const over = {
      isTTY: true,
      answers: ["y"],
      onQuestion: () => db.exec("CREATE TABLE late (id integer)"),
    }
    const error = await rejection(push(LOSES, over))
    expect(error.message).toBe("the database changed while waiting; nothing was applied")
    expect(sqliteTables(db)).toEqual(["late", "orders"])
  })
})

describe("sumak migrate up with a file that loses data", () => {
  beforeEach(async () => {
    db.exec("DROP TABLE orders")
    await h.generate(live(posts({ nick: text() })), "first")
    await h.run(live(), "up")
    h.write("20261218143001_wipe.sql", "-- sumak:statement destructive\nDELETE FROM posts;\n")
    h.write("20261218143002_seed.sql", "INSERT INTO posts VALUES (2, 'b', NULL);\n")
    await h.run(live(), "hash")
    db.exec("INSERT INTO posts VALUES (1, 'a', NULL)")
  })

  const ids = () => db.prepare("SELECT id FROM posts").all()

  it("lists the marked statements and asks", async () => {
    const over = { isTTY: true, answers: ["n"] }
    expect((await rejection(h.run(live(), "up", {}, over))).message).toBe("nothing was applied")
    expect(h.stderr).toBe("20261218143001_wipe.sql: DELETE FROM posts [destructive]\n")
    expect(h.questions).toEqual(["Apply 2 statements (1 destructive)? [y/N] "])
    expect(ids()).toEqual([{ id: 1 }])

    expect(await h.run(live(), "up", {}, { isTTY: true, answers: ["y"] })).toBe(0)
    expect(h.stdout).toBe("2 applied\n")
    expect(ids()).toEqual([{ id: 2 }])
  })

  it("needs --yes without a terminal, and asks nothing when no pending file is marked", async () => {
    expect((await rejection(h.run(live(), "up"))).message).toContain("pass --yes")
    expect(ids()).toEqual([{ id: 1 }])
    expect(await h.run(live(), "up", { yes: true })).toBe(0)
    expect(ids()).toEqual([{ id: 2 }])
    expect(await h.run(live(), "up")).toBe(0)
    expect(h.stdout).toBe("0 applied\n")
  })
})
