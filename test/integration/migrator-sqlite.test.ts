import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { InvalidConfigError, InvalidMigrationPlanError } from "../../src/errors.ts"
import { introspectSqlite } from "../../src/introspect/sqlite.ts"
import type { MigrationFile } from "../../src/migrate/files.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { MigrationLockTimeoutError } from "../../src/migrate/lock.ts"
import { createMigrator } from "../../src/migrate/migrator.ts"
import type { MigratorOptions } from "../../src/migrate/migrator.ts"
import { MigrationStepError } from "../../src/migrate/runner.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

type Database = BetterSqlite3Database & { close(): void; exec(sql: string): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Sqlite = (await import("better-sqlite3" as any)).default as new (path: string) => Database

let dir: string
let db: Database
let other: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sumak-files-"))
  db = new Sqlite(join(dir, "db.sqlite"))
  other = new Sqlite(join(dir, "db.sqlite"))
})

afterEach(() => {
  db.close()
  other.close()
  rmSync(dir, { recursive: true, force: true })
})

const instance = (on: Database) =>
  sumak({
    dialect: sqliteDialect(),
    driver: betterSqlite3Driver(on),
    schema: defineSchema({ tables: {} }),
  })
const migrator = (
  files: MigrationFile[],
  options: Omit<MigratorOptions, "files"> = {},
  on: Database = db,
) => createMigrator(instance(on), { files, ...options })
const all = (sql: string): any[] => db.prepare(sql).all() as any[]
const statements = (...sql: string[]): string =>
  sql.map((s) => `-- sumak:statement\n${s};\n`).join("")

const [A, B] = ["20261218143000", "20261218143001"]
const a = { name: `${A}_a.sql`, sql: statements("CREATE TABLE ms_a (id integer)") }
const b = {
  name: `${B}_b.sql`,
  sql: "CREATE TABLE ms_b (id integer); CREATE TABLE ms_c (n integer);",
}

describe("createMigrator on SQLite", () => {
  it("creates the history table and applies each file once", async () => {
    expect(await migrator([a, b]).up()).toHaveLength(2)
    expect(await migrator([a, b]).up()).toEqual([])
    const columns = all(
      "SELECT name || ' ' || lower(type) || ' ' || \"notnull\" || ' ' || pk AS c FROM pragma_table_info('sumak_migrations')",
    )
    expect(columns.map((r) => r.c)).toEqual([
      "id text 0 1",
      "name text 1 0",
      "checksum text 1 0",
      "statements_applied integer 1 0",
      "applied_at text 0 0",
      "duration_ms integer 0 0",
    ])
    expect(
      all("SELECT id, statements_applied AS n, applied_at AS at FROM sumak_migrations"),
    ).toEqual([
      { id: A, n: 1, at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) },
      { id: B, n: 2, at: expect.any(String) },
    ])
  })

  it("is not in the live schema or in introspection", async () => {
    await migrator([a]).up()
    const live = await readLiveSchema(instance(db), defineSchema({ tables: {} }))
    expect(live.removals).toEqual(["table ms_a"])
    const found = await introspectSqlite(betterSqlite3Driver(db))
    expect(found.tables.map((t) => t.name)).toEqual(["ms_a"])
  })

  it("applies each file once when two connections run at once", async () => {
    // A busy wait would block the other run, which shares this thread, so the loser gives up at once.
    const runs = await Promise.allSettled([
      migrator([a, b], { lockTimeoutMs: 0 }).up(),
      migrator([a, b], { lockTimeoutMs: 0 }, other).up(),
    ])
    expect(runs.some((r) => r.status === "fulfilled")).toBe(true)
    for (const run of runs) {
      if (run.status === "rejected") expect(run.reason).toBeInstanceOf(MigrationLockTimeoutError)
    }
    expect(all("SELECT id FROM sumak_migrations ORDER BY id")).toEqual([{ id: A }, { id: B }])
  })

  it("leaves nothing of a file that fails", async () => {
    const bad = {
      name: `${B}_bad.sql`,
      sql: statements("CREATE TABLE ms_b (id integer)", "SELEC 1"),
    }
    const error = await migrator([a, bad])
      .up()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationStepError)
    expect(error).toMatchObject({ file: bad.name, index: 1, transactional: true })
    expect(all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).toEqual([
      { name: "ms_a" },
      { name: "sumak_migrations" },
    ])
  })

  it("runs a file without a transaction only without the lock", async () => {
    const none = { name: a.name, sql: `-- sumak:transaction none\n${a.sql}` }
    await expect(migrator([none]).up()).rejects.toBeInstanceOf(InvalidConfigError)
    expect(all("SELECT name FROM sqlite_master")).toEqual([])
    expect(await migrator([none], { lock: false }).up()).toHaveLength(1)
    expect(await migrator([none]).up()).toEqual([])
  })
})

describe("a file that rebuilds a table", () => {
  const NEW = '"__sumak_new_ms_u"'
  const rebuild = (create: string, copy: string, extra: string[] = [], destructive = false) => ({
    name: `${B}_rebuild.sql`,
    sql: `-- sumak:rebuild\n${statements(`CREATE TABLE ${NEW} ${create}`)}-- sumak:statement${destructive ? " destructive" : ""}\nINSERT INTO ${NEW} ${copy};\n${statements('DROP TABLE "ms_u"', `ALTER TABLE ${NEW} RENAME TO "ms_u"`, ...extra)}`,
  })
  const first = {
    name: `${A}_first.sql`,
    sql: statements(
      "CREATE TABLE ms_u (id integer PRIMARY KEY AUTOINCREMENT, name text)",
      "CREATE TABLE ms_o (user_id integer REFERENCES ms_u (id) ON DELETE CASCADE)",
      "CREATE VIEW ms_v AS SELECT name FROM ms_u",
    ),
  }
  const good = rebuild(
    "(id integer PRIMARY KEY AUTOINCREMENT, name text NOT NULL)",
    '("id", "name") SELECT "id", "name" FROM "ms_u"',
  )
  const tableText = () => all("SELECT sql FROM sqlite_master WHERE name = 'ms_u'")[0].sql

  beforeEach(async () => {
    db.exec("PRAGMA foreign_keys = ON")
    await migrator([first]).up()
    db.exec("INSERT INTO ms_u (name) VALUES ('x'); INSERT INTO ms_o VALUES (1)")
  })

  it("keeps the children, the views and foreign_keys", async () => {
    await migrator([first, good]).up()
    expect(tableText()).toContain("NOT NULL")
    expect(all("SELECT user_id FROM ms_o")).toEqual([{ user_id: 1 }])
    expect(all("SELECT name FROM ms_v")).toEqual([{ name: "x" }])
    expect(all("PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1 }])
    expect(all("PRAGMA legacy_alter_table")).toEqual([{ legacy_alter_table: 0 }])
  })

  it.each<[string, () => MigrationFile, string]>([
    [
      "a column the file does not copy",
      () => {
        db.exec("ALTER TABLE ms_u ADD COLUMN live_only text")
        return good
      },
      'would lose column "live_only" of "ms_u"',
    ],
    [
      "an index the file does not create again",
      () => {
        db.exec("CREATE INDEX ms_live_ix ON ms_u (name)")
        return good
      },
      'would lose index "ms_live_ix" on "ms_u"',
    ],
    [
      "an index whose name is part of one the file drops",
      () => {
        db.exec("CREATE INDEX ms_live ON ms_u (name); CREATE INDEX ms_live_ix ON ms_u (name)")
        return { ...good, sql: good.sql + statements('DROP INDEX IF EXISTS "ms_live_ix"') }
      },
      'would lose index "ms_live" on "ms_u"',
    ],
    [
      "AUTOINCREMENT",
      () =>
        rebuild(
          "(id integer PRIMARY KEY, name text)",
          '("id", "name") SELECT "id", "name" FROM "ms_u"',
        ),
      "would lose its AUTOINCREMENT",
    ],
    [
      "the parent of a row",
      () =>
        rebuild(
          "(id integer PRIMARY KEY AUTOINCREMENT, name text)",
          '("id", "name") SELECT "id" + 1, "name" FROM "ms_u"',
        ),
      "rows reference a parent that does not exist",
    ],
    [
      "a column a view reads",
      () =>
        rebuild(
          "(id integer PRIMARY KEY AUTOINCREMENT)",
          '("id") SELECT "id" FROM "ms_u"',
          [],
          true,
        ),
      "a view or trigger no longer works",
    ],
  ])("is rolled back when it would lose %s", async (_name, make, message) => {
    const file = make()
    const before = tableText()
    const error = await migrator([first, file])
      .up()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidMigrationPlanError)
    expect((error as Error).message).toContain(message)
    expect(tableText()).toBe(before)
    expect(all("SELECT id, name FROM ms_u")).toEqual([{ id: 1, name: "x" }])
    expect(all("SELECT id FROM sumak_migrations")).toEqual([{ id: A }])
    expect(all("PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1 }])
  })

  it("drops a column when the copy is marked destructive, and an index the file drops", async () => {
    db.exec("CREATE INDEX ms_live_ix ON ms_u (name); DROP VIEW ms_v")
    const file = rebuild(
      "(id integer PRIMARY KEY AUTOINCREMENT)",
      '("id") SELECT "id" FROM "ms_u"',
      ['DROP INDEX IF EXISTS "ms_live_ix"'],
      true,
    )
    await migrator([first, file]).up()
    expect(all("SELECT * FROM ms_u")).toEqual([{ id: 1 }])
  })
})
