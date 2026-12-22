import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectSqlite } from "../../src/introspect/sqlite.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

type Raw = BetterSqlite3Database & { close(): void; exec(sql: string): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

let raw: Raw

beforeEach(() => {
  raw = new Database(":memory:")
})
afterEach(() => {
  raw.close()
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tables = Record<string, any>

const connect = (tables: Tables) =>
  sumak({
    dialect: sqliteDialect(),
    schema: defineSchema({ tables }),
    driver: betterSqlite3Driver(raw),
  })
const renamesOf = ({ renames }: MigrationOptions): Pick<MigrationOptions, "renames"> =>
  renames === undefined ? {} : { renames }
const plan = async (tables: Tables, opts: MigrationOptions = {}) => {
  const db = connect(tables)
  const live = await readLiveSchema(db, tables, renamesOf(opts))
  return {
    warnings: live.warnings,
    steps: planMigration(db, live.before, tables, opts).steps.map((s) => s.sql),
  }
}
const push = async (tables: Tables, opts: MigrationOptions = {}): Promise<void> => {
  const db = connect(tables)
  const live = await readLiveSchema(db, tables, renamesOf(opts))
  await applyMigration(db, live.before, tables, opts)
}
const found = (): number =>
  Number(raw.prepare("SELECT count(*) AS n FROM t WHERE a = 'X'").all()[0]!.n)

const id = integer().primaryKey()

describe("a column collation on SQLite", () => {
  it("is created, compares by it and gives no plan again", async () => {
    const tables = { t: { id, a: text().collate("NOCASE") } }
    await push(tables)
    raw.exec("INSERT INTO t VALUES (1, 'x')")
    expect(found()).toBe(1)
    expect(await plan(tables)).toEqual({ steps: [], warnings: [] })
  })

  it("is changed by a rebuild, and taken back with BINARY", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text)")
    raw.exec("INSERT INTO t VALUES (1, 'x')")
    await push({ t: { id, a: text().collate("NOCASE") } })
    expect(found()).toBe(1)
    const binary = { t: { id, a: text().collate("BINARY") } }
    await push(binary)
    expect(found()).toBe(0)
    expect(await plan(binary)).toEqual({ steps: [], warnings: [] })
  })

  it("stays when the schema does not say it, also when the column is renamed", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, old text COLLATE nocase, b text)")
    raw.exec("INSERT INTO t VALUES (1, 'x', 'b')")
    const same = await plan({ t: { id, old: text(), b: text() } })
    expect(same.steps).toEqual([])
    expect(same.warnings).toEqual([
      't.old has the collation nocase, which the schema does not say; it stays so. Declare .collate("nocase") to keep it in the schema, or .collate("BINARY") to change it',
    ])
    await push(
      { t: { id, a: text(), b: text().unique() } },
      { renames: { columns: { "t.old": "a" } } },
    )
    expect(found()).toBe(1)
  })

  it("stays on a column that a plan without destructive steps keeps", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text COLLATE NOCASE, b text)")
    raw.exec("INSERT INTO t VALUES (1, 'x', 'b')")
    await push({ t: { id, b: text().unique() } }, { allowDestructive: "ignore" })
    expect(found()).toBe(1)
  })

  it("is not lost by a plan that does not know it", async () => {
    raw.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text COLLATE NOCASE, b text)")
    const before = { t: { id, a: text(), b: text() } }
    const after = { t: { id, a: text(), b: text().unique() } }
    await expect(applyMigration(connect(after), before, after)).rejects.toThrow(
      'column "a" of "t" would lose COLLATE NOCASE',
    )
  })

  it("is read by introspection, on a text column", async () => {
    raw.exec(
      "CREATE TABLE t (a text COLLATE NOCASE NOT NULL, b text COLLATE BINARY, n integer COLLATE NOCASE)",
    )
    const schema = await introspectSqlite(betterSqlite3Driver(raw))
    expect(schema.warnings).toEqual([
      'column "t.n": COLLATE NOCASE is left out, because the column is not text',
    ])
    const code = generateSchemaCode(schema)
    expect(code).toContain('a: text().collate("NOCASE").notNull(),')
    expect(code).toContain("b: text(),")
  })
})
