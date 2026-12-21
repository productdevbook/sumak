import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createFunction } from "../../src/builder/ddl/function.ts"
import { migrateCommand } from "../../src/cli/commands/migrate.ts"
import type { CliConfig, SchemaSource } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import { runCli } from "../../src/cli/main.ts"
import { readMigrationFiles } from "../../src/cli/migration-files.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import {
  MigrationChecksumError,
  MigrationFileError,
  MigrationHistoryError,
} from "../../src/migrate/file-errors.ts"
import { createMigrator } from "../../src/migrate/migrator.ts"
import { splitMigrationSql } from "../../src/migrate/split-sql.ts"
import { column } from "../../src/query/expression.ts"
import { integer, serial, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

type Database = BetterSqlite3Database & { close(): void; exec(sql: string): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Sqlite = (await import("better-sqlite3" as any)).default as new (path: string) => Database

let dir: string
let db: Database
let stdout: string
let stderr: string

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-18T14:30:00Z"), toFake: ["Date"] })
  dir = join(mkdtempSync(join(tmpdir(), "sumak-generate-")), "migrations")
  db = new Sqlite(":memory:")
  stdout = ""
  stderr = ""
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
    stdout += chunk
    return true
  }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
    stderr += chunk
    return true
  }) as typeof process.stderr.write)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  db.close()
  rmSync(join(dir, ".."), { recursive: true, force: true })
})

const noDatabase = (): Driver => {
  throw new Error("a database was opened")
}
const offline = (
  dialect: CliConfig["dialect"],
  schema: SchemaSource,
  extra: Partial<CliConfig> = {},
): CliConfig => ({ dialect, driver: noDatabase, schema: () => schema, migrations: dir, ...extra })
const live = (schema: SchemaSource): CliConfig => ({
  ...offline("sqlite", schema),
  driver: () => betterSqlite3Driver(db),
})

const run = async (
  config: CliConfig,
  sub: string,
  flags: Record<string, string | boolean> = {},
): Promise<number> => {
  stdout = ""
  stderr = ""
  return migrateCommand(config, { flags, positional: [sub] })
}
const generate = (config: CliConfig, name: string, flags: Record<string, string | boolean> = {}) =>
  run(config, "generate", { name, ...flags })

const read = (name: string): string => readFileSync(join(dir, name), "utf8")
const sqlFiles = (): string[] => readdirSync(dir).filter((f) => f.endsWith(".sql"))
const tables = (): string[] =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name)

const posts = (columns: Record<string, any> = {}) =>
  defineSchema({
    tables: { posts: { id: integer().primaryKey(), title: text().notNull(), ...columns } },
  })

describe("sumak migrate generate", () => {
  it("writes the file, its snapshot and sumak.sum without a database", async () => {
    expect(await generate(offline("pg", posts()), "add_posts")).toBe(0)
    expect(readdirSync(dir).sort()).toEqual(["20261218143000_add_posts.sql", "meta", "sumak.sum"])
    expect(readdirSync(join(dir, "meta"))).toEqual(["20261218143000.snapshot.json"])
    expect(read("20261218143000_add_posts.sql")).toBe(
      '-- sumak:statement\nCREATE TABLE "posts" ("id" integer PRIMARY KEY NOT NULL, "title" text NOT NULL);\n',
    )
    const sum = read("sumak.sum").split("\n")
    expect(sum[0]).toBe("sumak.sum 1")
    expect(sum[1]).toMatch(/^dir sha256:[0-9a-f]{64}$/)
    expect(sum[2]).toMatch(/^20261218143000_add_posts\.sql sha256:[0-9a-f]{64}$/)
    expect(sum.slice(3)).toEqual([""])
    const snapshot = JSON.parse(read("meta/20261218143000.snapshot.json"))
    expect(snapshot).toMatchObject({
      version: 1,
      dialect: "pg",
      id: "20261218143000",
      parent: null,
      files: { "20261218143000_add_posts.sql": sum[2]!.split(" ")[1] },
    })
    expect(Object.keys(snapshot.schema.tables)).toEqual(["posts"])
  })

  it("prints no changes the second time and writes nothing", async () => {
    await generate(offline("pg", posts()), "add_posts")
    const before = [sqlFiles(), read("sumak.sum"), readdirSync(join(dir, "meta"))]
    vi.setSystemTime(new Date("2026-12-19T00:00:00Z"))
    expect(await generate(offline("pg", posts()), "again")).toBe(0)
    expect(stdout).toBe("no changes\n")
    expect([sqlFiles(), read("sumak.sum"), readdirSync(join(dir, "meta"))]).toEqual(before)
  })

  it("writes nothing for an empty schema", async () => {
    await generate(offline("pg", defineSchema({ tables: {} })), "none")
    expect(stdout).toBe("no changes\n")
    expect(existsSync(dir)).toBe(false)
  })

  it("compares with the newest snapshot, and gives a later id within one second", async () => {
    await generate(offline("pg", posts()), "add_posts")
    await generate(offline("pg", posts({ body: text() })), "add_body")
    expect(sqlFiles()).toEqual(["20261218143000_add_posts.sql", "20261218143001_add_body.sql"])
    expect(read("20261218143001_add_body.sql")).toBe(
      '-- sumak:statement\nALTER TABLE "posts" ADD COLUMN "body" text;\n',
    )
    expect(JSON.parse(read("meta/20261218143001.snapshot.json")).parent).toBe("20261218143000")
  })

  it("writes the same text for the same schema at another time", async () => {
    await generate(offline("pg", posts()), "one")
    const first = read("20261218143000_one.sql")
    rmSync(dir, { recursive: true })
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"))
    await generate(offline("pg", posts()), "one")
    expect(read("20270101000000_one.sql")).toBe(first)
  })

  it("writes a destructive statement only with --allow-destructive, and marks it", async () => {
    await generate(offline("pg", posts({ old: text() })), "add_posts")
    const refused = await generate(offline("pg", posts()), "drop_old").catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(CliError)
    expect((refused as Error).message).toContain("--allow-destructive")
    expect((refused as Error).message).toContain('DROP COLUMN "old"')
    expect(sqlFiles()).toHaveLength(1)

    await generate(offline("pg", posts()), "drop_old", { "allow-destructive": true })
    expect(read("20261218143001_drop_old.sql")).toBe(
      '-- sumak:statement destructive\nALTER TABLE "posts" DROP COLUMN "old";\n',
    )
  })

  it("makes a file of its own for a step that is committed alone", async () => {
    const make = (values: [string, ...string[]], extra: Record<string, any> = {}) => {
      const mood = namedEnum("mood", values)
      return defineSchema({
        enums: [mood],
        tables: { t: { id: integer().primaryKey(), mood: mood.column(), ...extra } },
      })
    }
    await generate(offline("pg", make(["a"])), "first")
    vi.setSystemTime(new Date("2026-12-20T10:20:59Z"))
    await generate(offline("pg", make(["a", "b"], { note: text() })), "more")
    expect(sqlFiles()).toEqual([
      "20261218143000_first.sql",
      "20261220102059_more.sql",
      "20261220102100_more.sql",
    ])
    expect(read("20261220102059_more.sql")).toContain('ALTER TYPE "mood" ADD VALUE')
    expect(read("20261220102100_more.sql")).toContain('ADD COLUMN "note"')
    const snapshot = JSON.parse(read("meta/20261220102100.snapshot.json"))
    expect(Object.keys(snapshot.files)).toEqual([
      "20261220102059_more.sql",
      "20261220102100_more.sql",
    ])
    expect(readdirSync(join(dir, "meta"))).toHaveLength(2)
  })

  it("says transaction none on MySQL, where every statement commits", async () => {
    await generate(offline("mysql", posts({ slug: varchar(20).unique() })), "add_posts")
    expect(read("20261218143000_add_posts.sql")).toMatch(
      /^-- sumak:transaction none\n-- sumak:statement\nCREATE TABLE `posts`/,
    )
  })

  it("prints for SQL Server too", async () => {
    await generate(offline("mssql", posts()), "add_posts")
    expect(read("20261218143000_add_posts.sql")).toContain("CREATE TABLE [posts]")
  })

  it("keeps a function body with semicolons in one statement", async () => {
    const touch = createFunction("touch")
      .returns("trigger")
      .plpgsql((b) => {
        b.exec(sumak({ dialect: sqliteDialect(), schema: posts() }).deleteFrom("posts").allRows())
        b.return(column("new"))
      })
      .buildNode()
    const schema = defineSchema({ tables: {}, functions: [touch] })
    await generate(offline("pg", schema), "touch")
    const { statements } = splitMigrationSql(read("20261218143000_touch.sql"))
    expect(statements).toHaveLength(1)
    expect(statements[0]!.sql).toMatch(/;[\s\S]*;[\s\S]*\$\$/)
    await generate(offline("pg", schema), "again")
    expect(stdout).toBe("no changes\n")
  })

  it.each([undefined, "Add", "a-b", "a b", ""])("refuses the name %s", async (name) => {
    const flags: Record<string, string> = name === undefined ? {} : { name }
    await expect(run(offline("pg", posts()), "generate", flags)).rejects.toBeInstanceOf(CliError)
  })

  it("stops when the files are not those of sumak.sum, or a snapshot is for another dialect", async () => {
    await generate(offline("pg", posts()), "add_posts")
    await expect(generate(offline("mysql", posts()), "x")).rejects.toBeInstanceOf(
      MigrationFileError,
    )
    writeFileSync(join(dir, "20261218143000_add_posts.sql"), "SELECT 1;\n")
    await expect(generate(offline("pg", posts({ a: text() })), "x")).rejects.toBeInstanceOf(
      MigrationChecksumError,
    )
    expect(sqlFiles()).toHaveLength(1)
  })
})

describe("two branches that follow the same migration", () => {
  it("stop generate and check, naming both files and the parent", async () => {
    await generate(offline("pg", posts()), "base")
    await generate(offline("pg", posts({ a: text() })), "add_a")
    const fork = JSON.parse(read("meta/20261218143001.snapshot.json"))
    writeFileSync(join(dir, "20261218143002_add_b.sql"), "SELECT 1;\n")
    writeFileSync(
      join(dir, "meta/20261218143002.snapshot.json"),
      JSON.stringify({ ...fork, id: "20261218143002", files: { "20261218143002_add_b.sql": "x" } }),
    )
    const config = offline("pg", posts({ a: text() }))
    expect(await run(config, "hash")).toBe(0)
    const message =
      "migrations 20261218143001_add_a.sql and 20261218143002_add_b.sql both follow 20261218143000_base.sql; delete one and generate it again"
    await expect(generate(config, "x")).rejects.toThrow(message)
    await expect(run(config, "check")).rejects.toBeInstanceOf(MigrationHistoryError)
    await expect(run(config, "check")).rejects.toThrow(message)
  })
})

describe("sumak migrate hash and check", () => {
  it("hash takes an edited and a new file into sumak.sum; check then passes", async () => {
    const config = offline("pg", posts())
    await generate(config, "add_posts")
    expect(await run(config, "check")).toBe(0)
    writeFileSync(join(dir, "20261218143001_seed.sql"), "INSERT INTO posts VALUES (1, 'a');\n")
    await expect(run(config, "check")).rejects.toThrow(
      "checksum mismatch: 20261218143001_seed.sql differs from sumak.sum; run sumak migrate hash",
    )
    expect(await run(config, "hash")).toBe(0)
    expect(await run(config, "check")).toBe(0)
    expect(read("sumak.sum").split("\n")).toHaveLength(5)
  })

  it("refuses a snapshot whose file is gone, which would hide its changes", async () => {
    await generate(offline("pg", posts()), "add_posts")
    const config = offline("pg", posts({ body: text() }))
    await generate(config, "add_body")
    rmSync(join(dir, "20261218143001_add_body.sql"))
    await run(config, "hash")
    const message =
      "20261218143001.snapshot.json: was written with 20261218143001_add_body.sql, which is gone"
    await expect(generate(config, "again")).rejects.toThrow(message)
    await expect(run(config, "check")).rejects.toThrow(message)

    rmSync(join(dir, "meta/20261218143001.snapshot.json"))
    await generate(config, "again")
    expect(read("20261218143001_again.sql")).toContain('ADD COLUMN "body"')
  })

  it("names the missing sumak.sum", async () => {
    mkdirSync(dir)
    writeFileSync(join(dir, "20261218143001_seed.sql"), "SELECT 1;\n")
    await expect(run(offline("pg", posts()), "check")).rejects.toThrow(
      "sumak.sum: is missing; run sumak migrate hash",
    )
  })
})

describe("sumak migrate up and status", () => {
  it("applies what generate wrote, reports the count, and 0 applied after that", async () => {
    await generate(live(posts()), "add_posts")
    await generate(live(posts({ body: text() })), "add_body")
    expect(await run(live(posts()), "status")).toBe(0)
    expect(stdout).toBe(
      "pending 20261218143000_add_posts.sql\npending 20261218143001_add_body.sql\n",
    )

    expect(await run(live(posts()), "up")).toBe(0)
    expect(stdout).toBe("2 applied\n")
    expect(tables()).toEqual(["posts", "sumak_migrations"])
    expect(await run(live(posts()), "up")).toBe(0)
    expect(stdout).toBe("0 applied\n")
    expect(await run(live(posts({ body: text() })), "plan")).toBe(0)
    expect(stdout).toBe("-- no changes\n")
  })

  it("up without a file fails and names push, which it was before", async () => {
    const error = await run(live(posts()), "up").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect((error as Error).message).toContain(`no migration files in ${dir}`)
    expect((error as Error).message).toContain("sumak migrate push")
    expect(tables()).toEqual([])
  })

  it("applies a generated table rebuild and keeps the rows", async () => {
    await generate(live(posts()), "add_posts")
    await run(live(posts()), "up")
    db.exec("INSERT INTO posts VALUES (1, 'a')")
    const next = posts({ title: text().notNull().defaultTo("none") })
    await generate(live(next), "title_default")
    const file = read("20261218143001_title_default.sql")
    expect(file).toMatch(/^-- sumak:rebuild\n-- sumak:statement\nCREATE TABLE "__sumak_new_posts"/)
    await run(live(next), "up")
    db.exec("INSERT INTO posts (id) VALUES (2)")
    expect(db.prepare("SELECT id, title FROM posts ORDER BY id").all()).toEqual([
      { id: 1, title: "a" },
      { id: 2, title: "none" },
    ])
    await run(live(next), "plan")
    expect(stdout).toBe("-- no changes\n")
  })

  describe("a rebuild of a table with foreign keys", () => {
    const linked = (author: any, title: any = text()) =>
      defineSchema({
        tables: {
          users: { id: integer().primaryKey() },
          posts: { id: integer().primaryKey(), author_id: author, editor_id: integer(), title },
        },
      })
    const key = integer().references("users", "id")
    const keys = () =>
      (db.prepare("PRAGMA foreign_key_list(posts)").all() as { from: string }[]).map((r) => r.from)
    const DROPS = '-- sumak:drops foreign key "posts" ("author_id") REFERENCES "users"'

    it("names a key the schema removes in a header, and up drops it", async () => {
      await generate(live(linked(key)), "add_posts")
      await run(live(linked(key)), "up")
      expect(keys()).toEqual(["author_id"])
      await generate(live(linked(integer())), "no_author_key")
      const file = read("20261218143001_no_author_key.sql")
      expect(file.startsWith(`-- sumak:rebuild\n${DROPS}\n-- sumak:statement\n`)).toBe(true)
      await run(live(linked(integer())), "up")
      expect(keys()).toEqual([])
      await run(live(linked(integer())), "plan")
      expect(stdout).toBe("-- no changes\n")
    })

    it("writes no header for a key that stays or gets another action", async () => {
      const cascade = integer().references("users", "id").onDelete("CASCADE")
      await generate(live(linked(key)), "add_posts")
      await run(live(linked(key)), "up")
      await generate(live(linked(cascade, text().notNull())), "cascade")
      expect(read("20261218143001_cascade.sql")).not.toContain("foreign key")
      await run(live(linked(cascade, text().notNull())), "up")
      expect(keys()).toEqual(["author_id"])
    })

    it("refuses to lose a key made by hand, and takes the line it prints", async () => {
      await generate(live(linked(integer())), "add_posts")
      await run(live(linked(integer())), "up")
      db.exec(`DROP TABLE posts;
        CREATE TABLE posts (id integer PRIMARY KEY NOT NULL, author_id integer REFERENCES users (id), editor_id integer, title text)`)
      const next = linked(integer(), text().notNull())
      await generate(live(next), "title_required")
      const name = "20261218143001_title_required.sql"
      await expect(run(live(next), "up")).rejects.toThrow(DROPS)
      expect(keys()).toEqual(["author_id"])
      const marked = read(name).replace("-- sumak:rebuild\n", `-- sumak:rebuild\n${DROPS}\n`)
      writeFileSync(join(dir, name), marked)
      await run(live(next), "hash")
      await run(live(next), "up")
      expect(keys()).toEqual([])
    })
  })

  it("status prints every state and exits 1", async () => {
    const write = (name: string, text: string): void => writeFileSync(join(dir, name), text)
    mkdirSync(dir)
    const config = live(posts())
    write("20261218143000_ok.sql", "CREATE TABLE s_a (id integer);\n")
    write("20261218143001_edited.sql", "CREATE TABLE s_b (id integer);\n")
    write("20261218143002_gone.sql", "CREATE TABLE s_c (id integer);\n")
    write(
      "20261218143003_broken.sql",
      "-- sumak:transaction none\nCREATE TABLE s_d (id integer);\nSELEC 1;\n",
    )
    await run(config, "hash")
    await expect(run(config, "up", { lock: false })).rejects.toThrow("SELEC 1")
    expect(stdout).toBe("")
    write("20261218143001_edited.sql", "CREATE TABLE s_b (id integer, n integer);\n")
    rmSync(join(dir, "20261218143002_gone.sql"))
    write("20261218143004_new.sql", "SELECT 1;\n")

    expect(await run(config, "status")).toBe(1)
    expect(stdout).toBe(`applied 20261218143000_ok.sql
modified 20261218143001_edited.sql
missing 20261218143002_gone.sql
failed 20261218143003_broken.sql
pending 20261218143004_new.sql
`)
  })

  it("up on an edited applied file fails with its name", async () => {
    await generate(live(posts()), "add_orders")
    await run(live(posts()), "up")
    const path = join(dir, "20261218143000_add_orders.sql")
    writeFileSync(path, `${readFileSync(path, "utf8")}-- edited\n`)
    const differs =
      "checksum mismatch: 20261218143000_add_orders.sql differs from sumak.sum; run sumak migrate hash"
    await expect(run(offline("sqlite", posts()), "up")).rejects.toThrow(differs)
    await run(live(posts()), "hash")
    await expect(run(live(posts()), "up")).rejects.toThrow(
      "checksum mismatch: 20261218143000_add_orders.sql was edited after it was applied",
    )
    expect(await run(live(posts()), "status")).toBe(1)
  })

  it("applies an older file only with --allow-unordered", async () => {
    vi.setSystemTime(new Date("2026-12-19T00:00:00Z"))
    await generate(live(posts()), "add_posts")
    await run(live(posts()), "up")
    writeFileSync(join(dir, "20261218000000_old.sql"), "CREATE TABLE u_old (id integer);\n")
    await run(live(posts()), "hash")
    await expect(run(live(posts()), "up")).rejects.toBeInstanceOf(MigrationHistoryError)
    expect(tables()).not.toContain("u_old")
    expect(await run(live(posts()), "up", { "allow-unordered": true })).toBe(0)
    expect(stdout).toBe("1 applied\n")
    expect(tables()).toContain("u_old")
  })

  it("shares the history with createMigrator(), which takes readMigrationFiles()", async () => {
    await generate(live(posts()), "add_posts")
    const files = await readMigrationFiles(dir)
    expect(files.map((f) => f.name)).toEqual(["20261218143000_add_posts.sql", "sumak.sum"])
    const instance = sumak({
      dialect: sqliteDialect(),
      driver: betterSqlite3Driver(db),
      schema: posts(),
    })
    expect(await createMigrator(instance, { files }).up()).toEqual([
      { id: "20261218143000", status: "applied" },
    ])
    await run(live(posts()), "up")
    expect(stdout).toBe("0 applied\n")
    expect(await readMigrationFiles(join(dir, "nowhere"))).toEqual([])
  })
})

describe("sumak migrate push beside a history", () => {
  const schema = defineSchema({
    tables: {
      posts: defineTable(
        "posts",
        { id: serial().primaryKey(), title: text().notNull() },
        { indexes: [{ name: "posts_title_ix", columns: ["title"] }] },
      ),
    },
  })

  it("warns, records nothing and never drops the history", async () => {
    await run(live(schema), "push")
    expect(stderr).not.toContain("warning")
    expect(existsSync(dir)).toBe(false)
    expect(tables()).toEqual(["posts"])
    rmSync(dir, { recursive: true, force: true })

    db.exec("DROP TABLE posts")
    await generate(live(schema), "add_posts")
    await run(live(schema), "up")
    db.exec("CREATE TABLE hand_table (id integer)")
    await run(live(schema), "plan")
    expect(stdout).not.toContain("sumak_migrations")
    expect(stderr).toContain("`migrate push` needs --allow-destructive:\n  - table hand_table\n")
    await run(live(schema), "push", { "allow-destructive": true })
    expect(stderr).toContain(
      "warning: this database has migration history; push is not recorded in it\n",
    )
    expect(tables()).toEqual(["posts", "sumak_migrations"])
    expect(db.prepare("SELECT count(*) AS n FROM sumak_migrations").all()).toEqual([{ n: 1 }])
  })
})

describe("the subcommands of sumak migrate", () => {
  it.each<[string[], Record<string, boolean>, string]>([
    [[], {}, "migrate needs a subcommand"],
    [["down"], {}, "Unknown migrate subcommand: down"],
    [["status"], { lock: false }, "--lock is not a flag of migrate status"],
    [
      ["up"],
      { "allow-destructive": true },
      "--allow-destructive is not a flag of migrate up; it is one of migrate generate, push, plan",
    ],
  ])("refuses %j %j", async (positional, flags, message) => {
    const error = await migrateCommand(offline("pg", posts()), { flags, positional }).catch(
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(CliError)
    expect((error as Error).message).toContain(message)
  })

  it("prints a checksum error on one line and exits 1", async () => {
    mkdirSync(dir)
    writeFileSync(join(dir, "20261218143001_seed.sql"), "SELECT 1;\n")
    const config = join(dir, "..", "sumak.config.mjs")
    writeFileSync(
      config,
      `import { defineSchema } from "${process.cwd()}/src/schema/define-schema.ts"
export default {
  dialect: "pg",
  driver: () => { throw new Error("a database was opened") },
  schema: () => defineSchema({ tables: {} }),
  migrations: ${JSON.stringify(dir)},
}`,
    )
    expect(await runCli(["migrate", "up", "--config", config])).toBe(1)
    expect(stderr).toBe("error: sumak.sum: is missing; run sumak migrate hash\n")
  })
})
