import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { InvalidConfigError, InvalidMigrationPlanError } from "../../src/errors.ts"
import { sql } from "../../src/index.ts"
import { DestructiveMigrationError } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, MigrationStepError, planMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { bigint, integer, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

type Raw = BetterSqlite3Database & { close(): void; exec(sql: string): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

let raw: Raw

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec("PRAGMA foreign_keys = ON")
})

afterEach(() => {
  raw.close()
})

const query = async (text: string) => raw.prepare(text).all()
const pragma = async (name: string): Promise<unknown> => (await query(`PRAGMA ${name}`))[0]![name]
const objects = async (): Promise<string[]> =>
  (
    await query("SELECT type, name FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name")
  ).map((r) => `${String(r.type)} ${String(r.name)}`)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tables = Record<string, any>

const connect = (tables: Tables, version?: string) =>
  sumak({
    dialect: sqliteDialect(version === undefined ? {} : { version }),
    schema: defineSchema({ tables }),
    driver: betterSqlite3Driver(raw),
  })

const livePlan = async (tables: Tables, opts: MigrationOptions = {}, version?: string) => {
  const db = connect(tables, version)
  const live = await readLiveSchema(db, tables)
  return planMigration(db, live.before, tables, opts)
}

const push = async (tables: Tables, opts: MigrationOptions = {}, version?: string) => {
  const db = connect(tables, version)
  const live = await readLiveSchema(db, tables)
  return applyMigration(db, live.before, tables, opts)
}

const statements = async (tables: Tables, opts: MigrationOptions = {}, version?: string) =>
  (await livePlan(tables, opts, version)).steps.map((s) => s.sql)

const expectClean = async (): Promise<void> => {
  expect(await pragma("foreign_keys")).toBe(1)
  expect(await pragma("legacy_alter_table")).toBe(0)
  expect((await objects()).filter((o) => o.includes("__sumak"))).toEqual([])
}

describe("a change SQLite cannot ALTER", () => {
  it("rebuilds the table once for every change of it, with its indexes and triggers", async () => {
    raw.exec(`
      CREATE TABLE users (id integer PRIMARY KEY NOT NULL, name text, age text DEFAULT '1', gone text);
      CREATE INDEX "users_name_idx" ON "users" ("name");
      CREATE TABLE log (msg text);
      CREATE TRIGGER users_ai AFTER INSERT ON users BEGIN INSERT INTO log VALUES (new.name); END;
      INSERT INTO users (id, name, age, gone) VALUES (3, 'a', '7', 'x');
    `)
    const next = {
      users: defineTable(
        "users",
        { id: integer().primaryKey(), name: text().unique(), age: integer().defaultTo(2) },
        { indexes: [{ name: "users_name_idx", columns: ["name"] }] },
      ),
      log: { msg: text() },
    }
    const plan = await livePlan(next, { allowDestructive: true })
    expect(plan.steps.map((s) => s.sql)).toEqual([
      'CREATE TABLE "__sumak_new_users" ("id" integer PRIMARY KEY NOT NULL, "name" text UNIQUE, "age" integer DEFAULT 2)',
      'INSERT INTO "__sumak_new_users" (rowid, "id", "name", "age") SELECT rowid, "id", "name", "age" FROM "users"',
      'DROP TABLE "users"',
      'ALTER TABLE "__sumak_new_users" RENAME TO "users"',
      'CREATE INDEX "users_name_idx" ON "users" ("name")',
      "CREATE TRIGGER users_ai AFTER INSERT ON users BEGIN INSERT INTO log VALUES (new.name); END",
    ])
    expect(plan.modes).toEqual(plan.steps.map(() => "shared"))

    await push(next, { allowDestructive: true })
    raw.exec("DELETE FROM log; INSERT INTO users (name) VALUES ('b')")
    expect(await query("SELECT id, name, age, typeof(age) AS t FROM users ORDER BY id")).toEqual([
      { id: 3, name: "a", age: 7, t: "integer" },
      { id: 4, name: "b", age: 2, t: "integer" },
    ])
    expect(await query("SELECT msg FROM log")).toEqual([{ msg: "b" }])
    expect(await statements(next)).toEqual([])
    await expectClean()
  })

  it("is destructive only when a column goes or a type narrows", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a integer, b bigint)")
    const id = integer().primaryKey()
    expect((await livePlan({ t: { id, a: text(), b: bigint() } })).hasDestructiveSteps).toBe(false)
    await expect(livePlan({ t: { id, a: integer(), b: integer() } })).rejects.toThrow(
      DestructiveMigrationError,
    )
    await expect(livePlan({ t: { id, a: text() } })).rejects.toThrow(DestructiveMigrationError)
    const plan = await livePlan({ t: { id, a: text() } }, { allowDestructive: true })
    expect(plan.nodes.map((n) => "destructive" in n && n.destructive === true)).toEqual([
      false,
      true,
      false,
      false,
    ])
  })

  it("keeps the removed column when the plan skips destructive steps", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a integer, b text)")
    raw.exec("CREATE INDEX t_b ON t (b)")
    raw.exec("INSERT INTO t VALUES (1, 2, 'kept')")
    await push({ t: { id: integer().primaryKey(), a: text() } }, { allowDestructive: "ignore" })
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, a: "2", b: "kept" }])
    expect(await objects()).toEqual(["index t_b", "table t"])
  })

  it("selects typeMigrations and backfill expressions, and copies under the new name", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, price text, old integer)")
    raw.exec("INSERT INTO t VALUES (1, '$5', 9)")
    const next = {
      t: {
        id: integer().primaryKey(),
        price: integer(),
        fresh: integer(),
        twice: integer().notNull(),
      },
    }
    const db = connect(next)
    const before = { t: { id: integer().primaryKey(), price: text(), old: integer() } }
    const opts = {
      allowDestructive: true,
      renames: { columns: { "t.old": "fresh" } },
      typeMigrations: { "t.price": { using: sql`CAST(substr("price", 2) AS integer)` } },
      backfill: { "t.twice": sql`"fresh" * 2` },
    }
    expect(planMigration(db, before, next, opts).steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE "t" RENAME COLUMN "old" TO "fresh"',
      'CREATE TABLE "__sumak_new_t" ("id" integer PRIMARY KEY NOT NULL, "price" integer, "fresh" integer, "twice" integer NOT NULL)',
      'INSERT INTO "__sumak_new_t" (rowid, "id", "price", "fresh", "twice") SELECT rowid, "id", CAST(substr("price", 2) AS integer), "fresh", "fresh" * 2 FROM "t"',
      'DROP TABLE "t"',
      'ALTER TABLE "__sumak_new_t" RENAME TO "t"',
    ])
    await applyMigration(db, before, next, opts)
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, price: 5, fresh: 9, twice: 18 }])
  })

  it("rebuilds for a changed primary key, foreign key and generated expression", async () => {
    raw.exec(`
      CREATE TABLE p (id integer PRIMARY KEY NOT NULL);
      CREATE TABLE t (a integer NOT NULL, b integer NOT NULL, c integer GENERATED ALWAYS AS (a + 1) STORED);
      INSERT INTO p VALUES (1);
      INSERT INTO t (a, b) VALUES (1, 1);
    `)
    const p = { id: integer().primaryKey() }
    const a = integer().notNull()
    const generated = (text: string) =>
      integer().generatedAlwaysAs(sql.unsafe(text), { stored: true })
    const same = { p, t: { a, b: a, c: generated("a + 1") } }
    expect(await statements(same)).toEqual([])
    for (const t of [
      defineTable("t", same.t, { constraints: { primaryKey: ["a", "b"] } }),
      { ...same.t, b: a.references("p", "id") },
      { ...same.t, c: generated("a + 2") },
    ]) {
      await push({ p, t }, { allowDestructive: true })
      expect(await statements({ p, t })).toEqual([])
    }
    expect(await query("SELECT * FROM t")).toEqual([{ a: 1, b: 1, c: 3 }])
    await expectClean()
  })

  it("treats two names of one SQLite type as the same", async () => {
    const db = connect({ t: { a: varchar(10) } })
    expect(
      planMigration(db, { t: { a: integer() } }, { t: { a: integer().notNull() } }, {}).steps,
    ).not.toEqual([])
    expect(planMigration(db, { t: { a: bigint() } }, { t: { a: bigint() } }).steps).toEqual([])
  })
})

describe("NOT NULL and CHECK", () => {
  const before = { t: { id: integer().primaryKey(), a: text() } }
  const after = {
    t: defineTable(
      "t",
      { id: integer().primaryKey(), a: text().notNull() },
      { constraints: { checks: [{ name: "t_a_short", expression: "length(a) < 5" }] } },
    ),
  }

  it("use ALTER from SQLite 3.53", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text)")
    raw.exec("INSERT INTO t VALUES (1, 'x')")
    expect(planMigration(connect(after, "3.53"), before, after).steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE "t" ALTER COLUMN "a" SET NOT NULL',
      'ALTER TABLE "t" ADD CONSTRAINT "t_a_short" CHECK (length(a) < 5)',
    ])
    if (Number(String((await query("SELECT sqlite_version() AS v"))[0]!.v).split(".")[1]) < 53) {
      await expect(push(after, {}, "3.53")).rejects.toThrow("from 3.53.0")
      return
    }
    await push(after, {}, "3.53")
    expect(() => raw.exec("INSERT INTO t VALUES (2, NULL)")).toThrow(/NOT NULL/)
    expect(() => raw.exec("INSERT INTO t VALUES (2, 'too long')")).toThrow(/CHECK/)
    expect(await statements(after, {}, "3.53")).toEqual([])

    await push(before, { allowDestructive: true }, "3.53")
    raw.exec("INSERT INTO t VALUES (2, NULL)")
    expect(await statements(before, {}, "3.53")).toEqual([])
  })

  it("rebuild the table on an older version", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text)")
    raw.exec("INSERT INTO t VALUES (1, 'x')")
    expect((await livePlan(after)).nodes.map((n) => n.type)).toEqual([
      "create_table",
      "rebuild_copy",
      "drop_table",
      "alter_table",
    ])
    await push(after)
    expect(() => raw.exec("INSERT INTO t VALUES (2, NULL)")).toThrow(/NOT NULL/)
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, a: "x" }])
  })
})

describe("a column CHECK with a name of its own", () => {
  const table = (expression?: string, name?: string) => ({
    t: {
      id: integer().primaryKey(),
      a:
        expression === undefined
          ? text()
          : text().check(expression, name === undefined ? {} : { name }),
    },
  })
  const stored = async () =>
    String((await query("SELECT sql FROM sqlite_master WHERE name = 't'"))[0]!.sql)

  it.each([
    ["missing", table()],
    ["without a name", table("length(a) < 5")],
    ["under another name", table("length(a) < 5", "ck_old")],
    ["with another expression", table("length(a) < 9", "ck_a")],
  ])("is brought to a table that has it %s, once", async (_case, before) => {
    const after = table("length(a) < 5", "ck_a")
    await push(before)
    raw.exec("INSERT INTO t VALUES (1, 'x')")
    await push(after, { allowDestructive: true })
    expect(await stored()).toContain('CONSTRAINT "ck_a" CHECK (length(a) < 5)')
    expect((await stored()).match(/CHECK/g)).toHaveLength(1)
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, a: "x" }])
    expect(await statements(after)).toEqual([])
  })

  it("comes with a column that is added, beside one that stays", async () => {
    const named = table("length(a) < 5", "ck_a").t
    await push({ t: named })
    const after = { t: { ...named, b: integer().check("b > 0", { name: "ck_b" }) } }
    expect(await statements(after)).toEqual([
      'ALTER TABLE "t" ADD COLUMN "b" integer CONSTRAINT "ck_b" CHECK (b > 0)',
    ])
    await push(after)
    expect(await statements(after)).toEqual([])
  })
})

describe("what a rebuild leaves alone", () => {
  const children = `
    CREATE TABLE parent (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, v text);
    CREATE TABLE child (id integer PRIMARY KEY NOT NULL, parent_id integer REFERENCES parent(id) ON DELETE CASCADE);
    INSERT INTO parent (id, v) VALUES (1, '5'), (40, '6');
    DELETE FROM parent WHERE id = 40;
    INSERT INTO child VALUES (1, 1), (2, 1);
  `
  const child = {
    id: integer().primaryKey(),
    parent_id: integer().references("parent", "id").onDelete("CASCADE"),
  }
  const next = { parent: { id: integer().primaryKey(), v: integer() }, child }

  it("keeps the AUTOINCREMENT counter and the rows of children that cascade", async () => {
    raw.exec(children)
    await push(next, { allowDestructive: true })
    expect(await query("SELECT * FROM child ORDER BY id")).toEqual([
      { id: 1, parent_id: 1 },
      { id: 2, parent_id: 1 },
    ])
    raw.exec("INSERT INTO parent (v) VALUES (1)")
    expect(await query("SELECT id, v FROM parent ORDER BY id")).toEqual([
      { id: 1, v: 5 },
      { id: 41, v: 1 },
    ])
    expect(await query("SELECT name, seq FROM sqlite_sequence")).toEqual([
      { name: "parent", seq: 41 },
    ])
    raw.exec("DELETE FROM parent WHERE id = 1")
    expect(await query("SELECT * FROM child")).toEqual([])
    expect(await statements(next)).toEqual([])
    await expectClean()
  })

  it("refuses to lose AUTOINCREMENT when the plan was not made from the live database", async () => {
    raw.exec(children)
    const before = { parent: { id: integer().primaryKey(), v: text() }, child }
    await expect(
      applyMigration(connect(next), before, next, { allowDestructive: true }),
    ).rejects.toThrow(/AUTOINCREMENT/)
    await expectClean()
  })

  it("keeps the rowid of a table without an integer key", async () => {
    raw.exec("CREATE TABLE t (a text)")
    raw.exec("INSERT INTO t (rowid, a) VALUES (5, '1'), (9, '2')")
    await push({ t: { a: integer() } }, { allowDestructive: true })
    expect(await query("SELECT rowid, a FROM t")).toEqual([
      { rowid: 5, a: 1 },
      { rowid: 9, a: 2 },
    ])
  })

  it("puts both pragmas back as they were, whatever they were", async () => {
    raw.exec(children)
    raw.exec("PRAGMA legacy_alter_table = ON")
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({ tables: next }),
      driver: betterSqlite3Driver(raw, { foreignKeys: false }),
    })
    const live = await readLiveSchema(db, next)
    await applyMigration(db, live.before, next, { allowDestructive: true })
    expect(await pragma("foreign_keys")).toBe(0)
    expect(await pragma("legacy_alter_table")).toBe(1)
  })

  it("sets foreign_keys outside the transaction and legacy_alter_table inside", async () => {
    raw.exec(children)
    const ran: string[] = []
    const inner = betterSqlite3Driver(raw)
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({ tables: next }),
      driver: {
        ...inner,
        execute(text, params, options) {
          ran.push(text)
          return inner.execute(text, params, options)
        },
      },
    })
    const live = await readLiveSchema(db, next)
    ran.length = 0
    await applyMigration(db, live.before, next, { allowDestructive: true })
    const at = (text: string): number => ran.findIndex((s) => s.startsWith(text))
    expect(at("PRAGMA foreign_keys = OFF")).toBe(0)
    expect(at("BEGIN")).toBe(1)
    expect(at("PRAGMA legacy_alter_table = ON")).toBe(2)
    expect(at("COMMIT")).toBeGreaterThan(ran.indexOf("PRAGMA legacy_alter_table = OFF"))
    expect(ran.at(-1)).toBe("PRAGMA foreign_keys = ON")
  })
})

describe("a rebuild that would break something", () => {
  const next = { t: { id: integer().primaryKey(), a: integer() } }
  const before = { t: { id: integer().primaryKey(), a: text(), b: text() } }
  const unchanged = async (): Promise<void> => {
    expect(await query("SELECT typeof(a) AS a FROM t")).toEqual([{ a: "text" }])
    await expectClean()
  }

  beforeEach(() => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text, b text)")
    raw.exec("INSERT INTO t VALUES (1, '1', 'b')")
  })

  it("rolls back when a row references a parent that is gone", async () => {
    raw.exec("PRAGMA foreign_keys = OFF")
    raw.exec("CREATE TABLE kid (id integer PRIMARY KEY NOT NULL, t_id integer REFERENCES t(id))")
    raw.exec("INSERT INTO kid VALUES (4, 77)")
    raw.exec("PRAGMA foreign_keys = ON")
    const tables = {
      ...next,
      kid: { id: integer().primaryKey(), t_id: integer().references("t", "id") },
    }
    const error = await push(tables, { allowDestructive: true }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidMigrationPlanError)
    expect((error as Error).message).toContain('"kid" rowid 4 → "t"')
    await unchanged()
  })

  it("rolls back when a view reads a dropped column", async () => {
    raw.exec("CREATE VIEW v AS SELECT b FROM t")
    const error = await push(next, { allowDestructive: true }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidMigrationPlanError)
    expect((error as Error).message).toMatch(/view v.*no such column: b/)
    expect((error as Error).cause).toBeInstanceOf(Error)
    await unchanged()
  })

  it.each([
    ["index", "CREATE INDEX t_a ON t (a)", "t_a"],
    ["trigger", "CREATE TRIGGER t_tr AFTER INSERT ON t BEGIN SELECT 1; END", "t_tr"],
  ])("rolls back when an %s the plan does not know would be lost", async (kind, create, name) => {
    raw.exec(create)
    await expect(
      applyMigration(connect(next), before, next, { allowDestructive: true }),
    ).rejects.toThrow(`${kind} "${name}" on "t"`)
    await unchanged()
  })

  it("rolls back and names the step when the copy fails", async () => {
    raw.exec("INSERT INTO t VALUES (2, 'long', 'b')")
    const error = await push(
      { t: { id: integer().primaryKey(), a: text().check("length(a) < 2"), b: text() } },
      { allowDestructive: true },
      "3.45.0",
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationStepError)
    expect((error as MigrationStepError).applied).toEqual([])
    await expectClean()
  })

  it("is refused inside a transaction and without one", async () => {
    const db = connect(next)
    await expect(
      db.transaction((tx) => applyMigration(tx, before, next, { allowDestructive: true })),
    ).rejects.toThrow(/outside/)
    await expect(
      applyMigration(db, before, next, { allowDestructive: true, transaction: false, lock: false }),
    ).rejects.toThrow(InvalidConfigError)
    await unchanged()
  })
})

describe("a rebuild that would lose values", () => {
  const id = integer().primaryKey()

  it("rolls back over a column the plan does not know, whichever side forgot it", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text, b text)")
    raw.exec("INSERT INTO t VALUES (1, '1', 'b')")
    const known = { t: { id, a: text() } }
    const desired: Tables[] = [
      { t: { id, a: text().unique() } },
      { t: { id, a: text().unique(), b: text() } },
    ]
    for (const next of desired) {
      const error = await applyMigration(connect(next), known, next).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(InvalidMigrationPlanError)
      expect((error as Error).message).toContain('would lose column "b" of "t"')
    }
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, a: "1", b: "b" }])
    await expectClean()
  })

  it("rolls back when the table lacks a column the plan copies", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text)")
    raw.exec("INSERT INTO t VALUES (1, '1')")
    const before = { t: { id, a: text(), ghost: text() } }
    const next = { t: { id, a: text().unique(), ghost: text() } }
    await expect(applyMigration(connect(next), before, next)).rejects.toThrow(
      '"t" has no column "ghost" to copy',
    )
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, a: "1" }])
  })

  it("is destructive when a plain column becomes a generated one", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a integer, c integer)")
    raw.exec("INSERT INTO t VALUES (1, 1, 50)")
    const next = {
      t: {
        id,
        a: integer(),
        c: integer().generatedAlwaysAs(sql.unsafe("a + 1"), { stored: true }),
      },
    }
    await expect(livePlan(next)).rejects.toThrow(DestructiveMigrationError)
    expect(await statements(next, { allowDestructive: "ignore" })).toEqual([])
    await push(next, { allowDestructive: true })
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, a: 1, c: 2 }])
  })

  it("is destructive when text gets a numeric type and no expression converts it", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, code text)")
    raw.exec("INSERT INTO t VALUES (1, '007')")
    const next = { t: { id, code: integer() } }
    await expect(livePlan(next)).rejects.toThrow(DestructiveMigrationError)
    const typeMigrations = { "t.code": { using: sql`CAST("code" AS integer)` } }
    expect((await livePlan(next, { typeMigrations })).hasDestructiveSteps).toBe(false)
    await push(next, { allowDestructive: "ignore" })
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, code: "007" }])
  })

  it("does not convert a column again when its type does not change", () => {
    const next = { t: { id, price: integer(), n: integer().unique() } }
    const plan = planMigration(connect(next), { t: { id, price: integer(), n: integer() } }, next, {
      typeMigrations: { "t.price": { using: sql`"price" * 100` } },
    })
    expect(plan.steps[1]!.sql).toBe(
      'INSERT INTO "__sumak_new_t" (rowid, "id", "price", "n") SELECT rowid, "id", "price", "n" FROM "t"',
    )
  })

  it("keeps the collation of a copied column, which the schema does not mention", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, email text COLLATE NOCASE, n text)")
    raw.exec("INSERT INTO t VALUES (1, 'A@x', 'n')")
    const next = { t: { id, email: text(), n: text().unique() } }
    await push(next)
    const [table] = await query("SELECT sql FROM sqlite_master WHERE name = 't'")
    expect(table!.sql).toContain('"email" text COLLATE "NOCASE"')
    expect(await statements(next)).toEqual([])
    expect(await query("SELECT id FROM t WHERE email = 'a@X'")).toEqual([{ id: 1 }])
    await expectClean()
  })

  it.each([
    ["p_id integer REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED", "INITIALLY DEFERRED"],
    ["p_id integer, FOREIGN KEY (p_id) REFERENCES p(id) DEFERRABLE", ""],
  ])("keeps the deferral of %j, which the schema does not mention", async (columns, clause) => {
    raw.exec("CREATE TABLE p (id integer PRIMARY KEY NOT NULL)")
    raw.exec(`CREATE TABLE t (id integer PRIMARY KEY NOT NULL, ${columns})`)
    const t = { id, p_id: integer().references("p", "id").notNull() }
    await push({ p: { id }, t })
    const [table] = await query("SELECT sql FROM sqlite_master WHERE name = 't'")
    expect(String(table!.sql)).toContain(
      `REFERENCES "p"("id") DEFERRABLE${clause === "" ? "" : ` ${clause}`}`,
    )
    expect(await statements({ p: { id }, t })).toEqual([])
    await expectClean()
  })

  it.each([
    [
      "p_id integer REFERENCES p(id), n text UNIQUE ON CONFLICT REPLACE",
      'column "n" of "t" would lose ON CONFLICT REPLACE',
    ],
  ])("rolls back when a table of %j would lose a clause", async (columns, message) => {
    raw.exec("CREATE TABLE p (id integer PRIMARY KEY NOT NULL)")
    raw.exec(`CREATE TABLE t (id integer PRIMARY KEY NOT NULL, ${columns})`)
    raw.exec("INSERT INTO t VALUES (1, NULL, 'n')")
    const stored = await query("SELECT sql FROM sqlite_master WHERE name = 't'")
    const t = { id, p_id: integer().references("p", "id"), n: text().unique().notNull() }
    await expect(push({ p: { id }, t })).rejects.toThrow(message)
    expect(await query("SELECT sql FROM sqlite_master WHERE name = 't'")).toEqual(stored)
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, p_id: null, n: "n" }])
    await expectClean()
  })
})

describe("a rebuild of a table with ties to itself", () => {
  const id = integer().primaryKey()

  it("keeps rows that reference rows of the same table", async () => {
    raw.exec(`
      CREATE TABLE node (id integer PRIMARY KEY NOT NULL, parent_id integer REFERENCES node(id) ON DELETE CASCADE, v text);
      INSERT INTO node VALUES (1, NULL, 'a'), (2, 1, 'b');
    `)
    const next = {
      node: {
        id,
        parent_id: integer().references("node", "id").onDelete("CASCADE"),
        v: text().unique(),
      },
    }
    await push(next)
    expect(await query("SELECT * FROM node ORDER BY id")).toEqual([
      { id: 1, parent_id: null, v: "a" },
      { id: 2, parent_id: 1, v: "b" },
    ])
    expect(() => raw.exec("INSERT INTO node VALUES (3, 9, 'c')")).toThrow(/FOREIGN KEY/)
    raw.exec("DELETE FROM node WHERE id = 1")
    expect(await query("SELECT * FROM node")).toEqual([])
    expect(await statements(next)).toEqual([])
    await expectClean()
  })

  it("moves an AUTOINCREMENT table to WITHOUT ROWID, which has no counter", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, v text)")
    raw.exec("INSERT INTO t VALUES (7, 'a')")
    const next = { t: defineTable("t", { id, v: text() }, { withoutRowid: true }) }
    await push(next)
    expect(await query("SELECT * FROM t")).toEqual([{ id: 7, v: "a" }])
    expect(await statements(next)).toEqual([])
  })

  it("does not rebuild when only the name or the place of the primary key changes", () => {
    const next = { t: { id, a: text() } }
    const before = {
      t: defineTable(
        "t",
        { id: integer().notNull(), a: text() },
        { constraints: { primaryKey: { name: "t_pk", columns: ["id"] } } },
      ),
    }
    expect(planMigration(connect(next), before, next).steps).toEqual([])
  })
})

describe("a trigger of a table that is rebuilt and renamed", () => {
  const id = integer().primaryKey()

  it("follows a renamed column, and is found when it spells the table in another case", async () => {
    raw.exec(`
      CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text, n integer);
      CREATE TABLE log (msg text);
      CREATE TRIGGER t_ai AFTER INSERT ON T BEGIN INSERT INTO log VALUES (new.a); END;
      INSERT INTO t VALUES (1, 'x', 5);
      DELETE FROM log;
    `)
    const next = { t: { id, b: text(), n: text() }, log: { msg: text() } }
    await push(next, { renames: { columns: { "t.a": "b" } } })
    raw.exec("INSERT INTO t (b) VALUES ('y')")
    expect(await query("SELECT * FROM t ORDER BY id")).toEqual([
      { id: 1, b: "x", n: "5" },
      { id: 2, b: "y", n: null },
    ])
    expect(await query("SELECT * FROM log")).toEqual([{ msg: "y" }])
    await expectClean()
  })

  it("follows a renamed table, which keeps its AUTOINCREMENT counter", async () => {
    raw.exec(`
      CREATE TABLE old_t (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, a text);
      CREATE TABLE log (msg text);
      CREATE TRIGGER t_ai AFTER INSERT ON old_t BEGIN INSERT INTO log VALUES (new.a); END;
      INSERT INTO old_t VALUES (1, 'x'), (40, 'y');
      DELETE FROM old_t WHERE id = 40;
      DELETE FROM log;
    `)
    const next = { t: { id, a: text().unique() }, log: { msg: text() } }
    await push(next, { renames: { tables: { old_t: "t" } } })
    raw.exec("INSERT INTO t (a) VALUES ('z')")
    expect(await query("SELECT * FROM t ORDER BY id")).toEqual([
      { id: 1, a: "x" },
      { id: 41, a: "z" },
    ])
    expect(await query("SELECT * FROM log")).toEqual([{ msg: "z" }])
    await expectClean()
  })
})

describe("a table renamed in the same plan as a rebuild", () => {
  it("has its views and children follow the new name", async () => {
    raw.exec(`
      CREATE TABLE old_t (id integer PRIMARY KEY NOT NULL, a text);
      CREATE TABLE kid (id integer PRIMARY KEY NOT NULL, t_id integer REFERENCES old_t(id));
      INSERT INTO old_t VALUES (1, '1');
      INSERT INTO kid VALUES (1, 1);
    `)
    const id = integer().primaryKey()
    const before = {
      old_t: { id, a: text() },
      kid: { id, t_id: integer().references("old_t", "id") },
    }
    const next = { t: { id, a: integer() }, kid: { id, t_id: integer().references("t", "id") } }
    await applyMigration(connect(next), before, next, {
      allowDestructive: true,
      renames: { tables: { old_t: "t" } },
    })
    raw.exec("INSERT INTO kid VALUES (2, 1)")
    expect(() => raw.exec("INSERT INTO kid VALUES (3, 9)")).toThrow(/FOREIGN KEY/)
    expect(await statements(next)).toEqual([])
    await expectClean()
  })
})

describe("a rebuild of a table with a foreign key the plan does not know", () => {
  const id = integer().primaryKey()
  const free = integer()
  const tied = integer().references("p", "id")
  const t = (p_id: any, title: any = text()) => ({ id, p_id, q_id: integer(), title })
  const required = text().notNull()
  const keys = async () => (await query("PRAGMA foreign_key_list(t)")).map((r) => r.from).sort()
  const create = (p_id: string, q_id = "integer") =>
    raw.exec(`
      CREATE TABLE p (id integer PRIMARY KEY NOT NULL);
      CREATE TABLE q (id integer PRIMARY KEY NOT NULL);
      CREATE TABLE t (id integer PRIMARY KEY NOT NULL, p_id ${p_id}, q_id ${q_id}, title text);
      INSERT INTO p VALUES (1);
      INSERT INTO q VALUES (1);
      INSERT INTO t VALUES (1, 1, 1, 'a');
    `)
  const P = "integer REFERENCES p (id)"
  const Q = "integer REFERENCES q (id)"
  const [parent, other] = [{ id }, { id }]

  it("rolls back and names each key", async () => {
    create(P, Q)
    const before = { p: parent, q: other, t: t(free) }
    const next = { p: parent, q: other, t: t(free, required) }
    const error = await applyMigration(connect(next), before, next).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidMigrationPlanError)
    expect((error as Error).message).toContain('foreign key ("p_id") REFERENCES "p" of "t"')
    expect((error as Error).message).toContain('foreign key ("q_id") REFERENCES "q" of "t"')
    expect((error as Error).message).toContain("readLiveSchema()")
    expect(await keys()).toEqual(["p_id", "q_id"])
    expect(await query("SELECT * FROM t")).toEqual([{ id: 1, p_id: 1, q_id: 1, title: "a" }])
    await expectClean()
  })

  it("names only the key the before schema lacks", async () => {
    create(P, Q)
    const before = { p: parent, q: other, t: t(tied) }
    const next = { p: parent, q: other, t: t(free, required) }
    const error = await applyMigration(connect(next), before, next).catch((e: unknown) => e)
    expect((error as Error).message).toContain('("q_id") REFERENCES "q"')
    expect((error as Error).message).not.toContain('"p_id"')
    expect(await keys()).toEqual(["p_id", "q_id"])
  })

  it("drops a key the schema removes, from two schemas and from the live one", async () => {
    create(P)
    const before = { p: parent, q: other, t: t(tied) }
    const next = { p: parent, q: other, t: t(free) }
    const plan = planMigration(connect(next), before, next)
    expect(plan.nodes.find((n) => n.type === "rebuild_copy")).toMatchObject({
      droppedKeys: [{ columns: ["p_id"], table: "p" }],
    })
    await applyMigration(connect(next), before, next)
    expect(await keys()).toEqual([])
    raw.exec("DROP TABLE t; DROP TABLE p; DROP TABLE q")
    create(P)
    await push(next)
    expect(await keys()).toEqual([])
    await expectClean()
  })

  it("lets a key go with the column the plan drops", async () => {
    create(P)
    const { p_id: _gone, ...rest } = t(free)
    const next = { p: parent, q: other, t: rest }
    const before = { p: parent, q: other, t: t(free, required) }
    await applyMigration(connect(next), before, next, { allowDestructive: true })
    expect(await keys()).toEqual([])
  })

  it("follows a parent renamed in the same plan, whether the key stays or goes", async () => {
    const before = { p: parent, q: other, t: t(tied) }
    for (const stays of [true, false]) {
      raw.exec("DROP TABLE IF EXISTS t; DROP TABLE IF EXISTS renamed; DROP TABLE IF EXISTS q")
      create(P)
      const p_id = stays ? integer().references("renamed", "id") : free
      const next = { renamed: parent, q: other, t: t(p_id, required) }
      await applyMigration(connect(next), before, next, { renames: { tables: { p: "renamed" } } })
      expect(await keys()).toEqual(stays ? ["p_id"] : [])
    }
    await expectClean()
  })
})
