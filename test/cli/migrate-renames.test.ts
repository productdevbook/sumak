import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { parseArgs } from "../../src/cli/args.ts"
import type { Flags } from "../../src/cli/args.ts"
import type { CliEnvironment } from "../../src/cli/config.ts"
import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { MigrationRenameError } from "../../src/migrate/diff.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import type { AnySchema } from "./cli-config.ts"
import { migrationsHarness, openSqlite, rejection, sqliteTables } from "./migrations-harness.ts"
import type { Database } from "./migrations-harness.ts"

const h = migrationsHarness(vi)
let db: Database

beforeEach(() => {
  db = openSqlite()
  db.exec(`CREATE TABLE users (id integer PRIMARY KEY NOT NULL, fullname text NOT NULL);
    INSERT INTO users VALUES (1, 'Ada')`)
})
afterEach(() => db.close())

const users = (columns: Record<string, any>, name = "users"): AnySchema =>
  defineSchema({ tables: { [name]: { id: integer().primaryKey(), ...columns } } })
const required = () => text().notNull()
const renamed = users({ name: required() })

const live = (schema: AnySchema, migrate: CliEnvironment["migrate"] = {}): CliEnvironment =>
  h.config("sqlite", schema, () => betterSqlite3Driver(db), { migrate })
const rows = (table = "users") => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()
const flagsOf = (...argv: string[]): Flags => parseArgs(["migrate", "push", ...argv]).flags

const RENAME = 'ALTER TABLE "users" RENAME COLUMN "fullname" TO "name";\n'
const POSSIBLE =
  "possible rename users.fullname -> users.name; pass --rename users.fullname=name or --no-rename users.fullname"

describe("a likely rename", () => {
  it.each(["plan", "push"])("stops %s, also with --yes, and changes nothing", async (sub) => {
    const flags: Flags = sub === "push" ? { yes: true, "allow-destructive": true } : { json: true }
    expect((await rejection(h.run(live(renamed), sub, flags))).message).toBe(POSSIBLE)
    expect(h.stdout).toBe("")
    expect(h.questions).toEqual([])
    expect(rows()).toEqual([{ id: 1, fullname: "Ada" }])
  })

  it("stops generate, which writes nothing", async () => {
    await h.generate(live(users({ fullname: required() })), "first")
    const error = await rejection(
      h.generate(live(renamed), "second", { "allow-destructive": true }),
    )
    expect(error.message).toBe(POSSIBLE)
    expect(h.files()).toHaveLength(1)
    expect(h.snapshots()).toHaveLength(1)
  })

  it("is ambiguous with more columns on a side, on a terminal too", async () => {
    db.exec("ALTER TABLE users ADD COLUMN nick text")
    for (const sub of ["plan", "push"]) {
      const error = await rejection(h.run(live(renamed), sub, {}, { isTTY: true, answers: ["y"] }))
      expect(error.message).toBe(
        "ambiguous rename in users: dropped fullname, nick; added name; pass --rename or --no-rename for fullname and nick",
      )
      expect(h.questions).toEqual([])
    }
    const one = flagsOf("--no-rename", "users.nick")
    expect((await rejection(h.run(live(renamed), "push", one))).message).toBe(POSSIBLE)
  })

  it("is not one when the types differ", async () => {
    await h.run(live(users({ age: integer() })), "plan")
    expect(h.stdout).toContain('DROP COLUMN "fullname"')
    expect(h.stdout).toContain('ADD COLUMN "age" integer')
  })
})

describe("the question of a terminal", () => {
  it.each(["y", "YES"])("push plans the rename on %s", async (answer) => {
    const over = { isTTY: true, answers: [answer] }
    expect(await h.run(live(renamed), "push", {}, over)).toBe(0)
    expect(h.questions).toEqual(["Is users.fullname now users.name? [y/N] "])
    expect(rows()).toEqual([{ id: 1, name: "Ada" }])
  })

  it("push drops and adds on anything else, behind the gates of a drop", async () => {
    const next = live(users({ name: text() }))
    const refused = h.run(next, "push", {}, { isTTY: true, answers: ["n"] })
    expect((await rejection(refused)).message).toContain("  - column users.fullname")
    expect(rows()).toEqual([{ id: 1, fullname: "Ada" }])

    const over = { isTTY: true, answers: ["", "y"] }
    expect(await h.run(next, "push", { "allow-destructive": true }, over)).toBe(0)
    expect(h.questions).toHaveLength(2)
    expect(h.questions[1]).toMatch(/^Apply 2 statements \(1 destructive\)\?/)
    expect(rows()).toEqual([{ id: 1, name: null }])
  })

  it("is asked without the lock", async () => {
    const events: string[] = []
    const lock = {
      acquire: () => void events.push("acquire"),
      release: () => void events.push("release"),
    }
    const over = { isTTY: true, answers: ["y"], onQuestion: () => events.push("ask") }
    await h.run(live(renamed, { lock }), "push", {}, over)
    expect(events).toEqual(["acquire", "release", "ask", "acquire", "release"])
  })

  it("generate asks, plan never does", async () => {
    await h.generate(live(users({ fullname: required() })), "first")
    await h.generate(live(renamed), "second", {}, { isTTY: true, answers: ["y"] })
    expect(h.questions).toEqual(["Is users.fullname now users.name? [y/N] "])
    expect(h.read(h.files()[1]!)).toBe(`-- sumak:statement\n${RENAME}`)

    const plan = h.run(live(renamed), "plan", {}, { isTTY: true, answers: ["y"] })
    expect((await rejection(plan)).message).toBe(POSSIBLE)
    expect(h.questions).toEqual([])
  })
})

describe("--rename, --rename-table and --no-rename", () => {
  it("--rename keeps the values, the keys and the indexes", async () => {
    const people = (name: string) =>
      defineSchema({
        tables: {
          users: defineTable(
            "users",
            {
              id: integer().primaryKey(),
              [name]: text().notNull().unique(),
              boss: text().references("users", name as never),
            },
            { indexes: [{ name: "ix_name", columns: [name, "boss"] }] } as never,
          ),
        },
      })
    db.exec("DROP TABLE users")
    await h.run(live(people("fullname")), "push")
    db.exec("INSERT INTO users VALUES (1, 'Ada', NULL), (2, 'Bob', 'Ada')")

    const flags = flagsOf("--rename", "users.fullname=name")
    expect(await h.run(live(people("name")), "plan", flags)).toBe(0)
    expect(h.stdout).toBe(`-- alter_table\n${RENAME}\n`)
    expect(h.stderr).toBe("1 statement: 1 alter_table\n")

    expect(await h.run(live(people("name")), "push", flags)).toBe(0)
    expect(rows()).toEqual([
      { id: 1, name: "Ada", boss: null },
      { id: 2, name: "Bob", boss: "Ada" },
    ])
    for (const after of [flags, {}]) {
      await h.run(live(people("name")), "plan", after)
      expect(h.stdout).toBe("-- no changes\n")
    }
  })

  it("--rename beside a change of the column rebuilds the table with the values", async () => {
    const listed = users({ kind: text().notNull().oneOf(["Ada", "Bob"]) })
    db.exec("DROP TABLE users")
    await h.run(live(users({ fullname: text().notNull().oneOf(["Ada", "Bob"]) })), "push")
    db.exec("INSERT INTO users VALUES (1, 'Ada')")
    expect(await h.run(live(listed), "push", flagsOf("--rename=users.fullname=kind"))).toBe(0)
    expect(rows()).toEqual([{ id: 1, kind: "Ada" }])
    expect(() => db.exec("INSERT INTO users VALUES (2, 'Eve')")).toThrow(/CHECK/)
    await h.run(live(listed), "plan")
    expect(h.stdout).toBe("-- no changes\n")
  })

  it("--rename-table keeps the rows, and the columns can change with it", async () => {
    db.exec("ALTER TABLE users ADD COLUMN old integer")
    const people = live(users({ name: required() }, "people"))
    const flags = flagsOf("--rename-table", "users=people", "--rename", "people.fullname=name")
    await h.run(people, "plan", flags)
    expect(h.stdout.match(/^ALTER.*$/gm)).toEqual([
      'ALTER TABLE "users" RENAME TO "people";',
      'ALTER TABLE "people" DROP COLUMN "old";',
      'ALTER TABLE "people" RENAME COLUMN "fullname" TO "name";',
    ])
    expect(h.stderr).toContain("drop column people.old: 1 row, 0 not null\n")
    expect(sqliteTables(db)).toEqual(["users"])

    await h.run(people, "push", { ...flags, "allow-destructive": true, yes: true })
    expect(rows("people")).toEqual([{ id: 1, name: "Ada" }])
    await h.run(people, "plan")
    expect(h.stdout).toBe("-- no changes\n")
  })

  it("--no-rename drops the column and adds the other", async () => {
    const next = live(users({ name: text() }))
    const flags = flagsOf("--no-rename", "users.fullname")
    expect(await h.run(next, "plan", { ...flags, "fail-on": "warning" })).toBe(0)
    expect(h.stdout).toContain('DROP COLUMN "fullname"')
    expect(h.stderr).not.toContain("rename")
    const all = { ...flags, "allow-destructive": true, yes: true }
    expect(await h.run(next, "push", all)).toBe(0)
    expect(rows()).toEqual([{ id: 1, name: null }])
  })

  it.each<[string[], string]>([
    [
      ["--rename", "users.fullname=name", "--rename", "users.fullname=nick"],
      "users.fullname is renamed to name and to nick; remove one of them",
    ],
    [
      ["--rename-table", "a=b", "--rename-table", "a=c"],
      "a is renamed to b and to c; remove one of them",
    ],
    [
      ["--rename", "users.fullname=name", "--no-rename", "users.fullname"],
      "users.fullname is renamed to name and named by --no-rename; remove one of them",
    ],
    [["--rename", "fullname=name"], '--rename takes users.fullname=name, got "fullname=name"'],
    [["--rename", "users.fullname"], "--rename takes users.fullname=name"],
    [["--rename-table", "users="], "--rename-table takes old=new"],
    [["--no-rename", "fullname"], '--no-rename takes users.fullname, got "fullname"'],
  ])("%j is a usage error", async (argv, message) => {
    const error = await rejection(h.run(live(renamed), "push", flagsOf(...argv)))
    expect(error).toMatchObject({ code: "SUMAK_CLI_USAGE" })
    expect(error.message).toContain(message)
    expect(rows()).toEqual([{ id: 1, fullname: "Ada" }])
  })

  it("an entry that names nothing is an error", async () => {
    const plan = (...argv: string[]) => rejection(h.run(live(renamed), "plan", flagsOf(...argv)))
    const column = await plan("--no-rename=users.fullname", "--rename=users.fulname=name")
    expect(column).toBeInstanceOf(MigrationRenameError)
    expect(column.message).toContain('renames.columns["users.fulname"]')
    const table = await plan("--no-rename=users.fullname", "--rename-table=usrs=members")
    expect(table).toBeInstanceOf(MigrationRenameError)
    expect(table.message).toContain('renames.tables["usrs"]')
    expect(rows()).toEqual([{ id: 1, fullname: "Ada" }])
  })
})

describe("migrate.renames, typeMigrations and backfill of the config", () => {
  const renames = { columns: { "users.fullname": "name" } }

  it("are planned, and can stay when they are applied and on an empty database", async () => {
    const config = live(renamed, { renames })
    await h.run(config, "plan")
    expect(h.stdout).toBe(`-- alter_table\n${RENAME}\n`)
    await h.run(config, "push")
    expect(rows()).toEqual([{ id: 1, name: "Ada" }])
    await h.run(config, "plan")
    expect(h.stdout).toBe("-- no changes\n")

    db.exec("DROP TABLE users")
    expect(await h.run(config, "push")).toBe(0)
    expect(rows()).toEqual([])
    expect(await h.run(config, "baseline")).toBe(0)
  })

  it("reach generate, and verify makes the same file again", async () => {
    const first = users({ fullname: required() })
    await h.generate(live(first), "first")
    db.exec("DROP TABLE users")
    await h.run(live(first), "up")
    db.exec("INSERT INTO users VALUES (1, 'Ada')")

    const config = live(users({ name: required(), nick: required() }), {
      renames,
      backfill: { "users.nick": sql`'none'` },
    })
    await h.generate(config, "second")
    expect(h.read(h.files()[1]!)).toContain(RENAME)
    expect(await h.run(config, "verify")).toBe(0)
    await h.run(config, "up")
    expect(rows()).toEqual([{ id: 1, name: "Ada", nick: "none" }])
    expect(await h.run(config, "check")).toBe(0)
  })

  it("typeMigrations converts the values", async () => {
    const config = live(users({ fullname: integer() }), {
      typeMigrations: { "users.fullname": { using: sql`length(fullname)` } },
    })
    await h.run(config, "push", { "allow-destructive": true, yes: true })
    expect(rows()).toEqual([{ id: 1, fullname: 3 }])
  })

  it("contradict a flag that says something else", async () => {
    const run = (...argv: string[]) =>
      rejection(h.run(live(renamed, { renames }), "plan", flagsOf(...argv)))
    expect((await run("--rename=users.fullname=nick")).message).toContain("to name and to nick")
    expect((await run("--no-rename=users.fullname")).message).toContain("named by --no-rename")
  })
})

describe("reading for a rename", () => {
  const make = (name: string, column: string): AnySchema =>
    defineSchema({
      tables: {
        [name]: defineTable(
          name,
          {
            id: integer().primaryKey(),
            [column]: text().notNull().unique(),
            size: integer().generatedAlwaysAs(sql.unsafe(`length(${column})`), { stored: true }),
          },
          {
            constraints: { checks: [{ name: "short", expression: `length(${column}) < 9` }] },
            indexes: [
              { name: "ix_long", columns: ["id"], where: sql.unsafe(`length(${column}) > 3`) },
            ],
          } as never,
        ),
        posts: {
          id: integer().primaryKey(),
          author: text().references(name as never, column as never),
        },
      } as any,
    })
  const flags = flagsOf("--rename-table", "users=people", "--rename", "people.fullname=name")
  const renames = [
    'ALTER TABLE "users" RENAME TO "people";',
    'ALTER TABLE "people" RENAME COLUMN "fullname" TO "name";',
  ]
  const texts = () => db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()

  /** The app's driver, with every statement it is given. */
  const recorded = (log: string[]): Driver => {
    const driver = betterSqlite3Driver(db)
    return {
      ...driver,
      query: (text, ...rest) => (log.push(text), driver.query(text, ...rest)),
      execute: (text, ...rest) => (log.push(text), driver.execute(text, ...rest)),
    }
  }

  beforeEach(async () => {
    db.exec("DROP TABLE users")
    await h.run(live(make("users", "fullname")), "push")
  })

  it("compares each expression under the new names, and alters scratch tables only", async () => {
    const before = texts()
    const log: string[] = []
    const next = h.config("sqlite", make("people", "name"), () => recorded(log))
    await h.run(next, "plan", flags)
    expect(h.stdout.match(/^ALTER.*$/gm)).toEqual(renames)
    expect(h.stdout.match(/^-- /gm)).toHaveLength(2)
    const altered = log.filter((text) => text.startsWith("ALTER"))
    expect(altered).toHaveLength(2)
    for (const text of altered) expect(text).toMatch(/^ALTER TABLE "__sumak_scratch_people" /)
    expect(texts()).toEqual(before)

    expect(await h.run(live(make("people", "name")), "push", flags)).toBe(0)
    await h.run(live(make("people", "name")), "plan")
    expect(h.stdout).toBe("-- no changes\n")
  })

  it("compares an expression that changed with the rename as different", async () => {
    db.exec(`DROP INDEX ix_long; CREATE INDEX ix_long ON users (id) WHERE length(fullname) > 4`)
    await h.run(live(make("people", "name")), "plan", flags)
    expect(h.stdout).toContain('DROP INDEX IF EXISTS "ix_long"')
    expect(h.stdout).toMatch(/CREATE INDEX "ix_long".*> 3/)
  })
})
