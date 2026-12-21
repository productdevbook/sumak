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
import { createMigrator, fileMigrator } from "../../src/migrate/migrator.ts"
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

describe("a file that rebuilds a table with foreign keys of its own", () => {
  const NEW = '"__sumak_new_fk_c"'
  const first = {
    name: `${A}_first.sql`,
    sql: statements(
      "CREATE TABLE fk_p (id integer PRIMARY KEY, a integer, b integer, UNIQUE (a, b))",
      "CREATE TABLE fk_q (id integer PRIMARY KEY)",
    ),
  }
  const rebuild = (columns: string, headers: string[] = [], copied = "id, p_id, a, b") => ({
    name: `${B}_rebuild.sql`,
    sql: `${["-- sumak:rebuild", ...headers].join("\n")}\n${statements(
      `CREATE TABLE ${NEW} (${columns})`,
    )}-- sumak:statement${copied === "id, p_id, a, b" ? "" : " destructive"}\nINSERT INTO ${NEW} (${copied}) SELECT ${copied} FROM "fk_c";\n${statements(
      'DROP TABLE "fk_c"',
      `ALTER TABLE ${NEW} RENAME TO "fk_c"`,
    )}`,
  })
  const plain = "id integer PRIMARY KEY, p_id integer NOT NULL, a integer, b integer"
  const keys = () =>
    all("PRAGMA foreign_key_list(fk_c)")
      .map((r) => `${r.from} ${r.table}`)
      .sort()
  const child = (constraints: string) => {
    db.exec(
      `CREATE TABLE fk_c (id integer PRIMARY KEY, p_id integer, a integer, b integer${constraints});
       INSERT INTO fk_p VALUES (1, 2, 3);
       INSERT INTO fk_c VALUES (1, 1, 2, 3);`,
    )
  }
  const ONE = ", FOREIGN KEY (p_id) REFERENCES fk_p (id) ON DELETE CASCADE"
  const PAIR = ", FOREIGN KEY (a, b) REFERENCES fk_p (a, b)"
  const DROP_ONE = '-- sumak:drops foreign key "fk_c" ("p_id") REFERENCES "fk_p"'
  const DROP_PAIR = '-- sumak:drops foreign key "fk_c" ("a", "b") REFERENCES "fk_p"'

  beforeEach(async () => {
    db.exec("PRAGMA foreign_keys = ON")
    await migrator([first]).up()
  })

  it.each<[string, string, string[], string[], string[]]>([
    ["one key", ONE, [], [DROP_ONE], []],
    ["a key of two columns", PAIR, [], [DROP_PAIR], []],
    ["each of two keys", ONE + PAIR, [], [DROP_ONE, DROP_PAIR], []],
    ["the key the header does not name", ONE + PAIR, [DROP_ONE], [DROP_PAIR], [DROP_ONE]],
    [
      "a key to a table the header does not name",
      ONE,
      ['-- sumak:drops foreign key "fk_c" ("p_id") REFERENCES "fk_q"'],
      [DROP_ONE],
      [],
    ],
  ])("is rolled back when it would lose %s", async (_name, live, headers, named, unnamed) => {
    child(live)
    const before = keys()
    const files = [first, rebuild(plain, headers)]
    const { failure } = await fileMigrator(instance(db), { files }).rehearse()
    const refused = await migrator(files)
      .up()
      .catch((e: unknown) => e)
    for (const error of [failure?.error, refused]) {
      expect(error).toBeInstanceOf(InvalidMigrationPlanError)
      const { message } = error as Error
      expect(message).toContain("it would lose foreign key (")
      for (const line of named) expect(message).toContain(line)
      for (const line of unnamed) expect(message).not.toContain(line)
    }
    expect(keys()).toEqual(before)
    expect(all("SELECT id, p_id FROM fk_c")).toEqual([{ id: 1, p_id: 1 }])
    expect(all("SELECT id FROM sumak_migrations")).toEqual([{ id: A }])
    expect(all("PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1 }])
  })

  it("loses the keys its headers name", async () => {
    child(ONE + PAIR)
    await migrator([first, rebuild(plain, [DROP_ONE, DROP_PAIR])]).up()
    expect(keys()).toEqual([])
  })

  it("takes a key written another way, in another case or with another action as the same", async () => {
    child(", FOREIGN KEY (P_ID) REFERENCES FK_P")
    const next =
      'id integer PRIMARY KEY, "p_id" integer NOT NULL REFERENCES "fk_p" ("id") ON DELETE CASCADE, a integer, b integer'
    await migrator([first, rebuild(next)]).up()
    expect(keys()).toEqual(["p_id fk_p"])
  })

  it("loses a key with a column that a destructive copy leaves behind", async () => {
    child(ONE)
    await migrator([
      first,
      rebuild("id integer PRIMARY KEY, a integer, b integer", [], "id, a, b"),
    ]).up()
    expect(keys()).toEqual([])
  })

  it("does not lose the other keys to a destructive copy", async () => {
    child(ONE + PAIR)
    const file = rebuild("id integer PRIMARY KEY, a integer, b integer", [], "id, a, b")
    await expect(migrator([first, file]).up()).rejects.toThrow(DROP_PAIR)
    expect(keys()).toEqual(["a fk_p", "b fk_p", "p_id fk_p"])
  })
})
