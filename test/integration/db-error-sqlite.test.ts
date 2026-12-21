import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { DbError } from "../../src/errors.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { rejection } from "../helpers/errors.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
  options?: { timeout?: number },
) => BetterSqlite3Database & { close(): void }

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: { id: integer().primaryKey(), userName: text().notNull(), age: integer() },
    posts: { id: integer().primaryKey(), authorId: integer() },
  },
})

const directory = mkdtempSync(join(tmpdir(), "sumak-db-error-"))
const file = join(directory, "test.db")
const raw = new Database(file, { timeout: 0 })
const other = new Database(file, { timeout: 0 })
const db = sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })

beforeAll(() => {
  raw.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      user_name TEXT NOT NULL UNIQUE,
      age INTEGER CONSTRAINT users_age_check CHECK (age > 0)
    );
    CREATE TABLE posts (id INTEGER PRIMARY KEY, author_id INTEGER REFERENCES users (id));
    CREATE TRIGGER posts_frozen BEFORE UPDATE ON posts
      BEGIN SELECT RAISE(ABORT, 'posts are frozen'); END;
    INSERT INTO users VALUES (1, 'ada', 36);
    INSERT INTO posts VALUES (1, 1);
  `)
})
afterAll(() => {
  raw.close()
  other.close()
  rmSync(directory, { recursive: true, force: true })
})

const add = (id: number, userName: string, age?: number) =>
  db
    .insertInto("users")
    .values({ id, userName, ...(age === undefined ? {} : { age }) })
    .exec()

describe("errors of a real SQLite", () => {
  const cases: [string, () => Promise<unknown>, object][] = [
    [
      "unique",
      () => add(2, "ada"),
      {
        kind: "unique",
        nativeCode: "SQLITE_CONSTRAINT_UNIQUE",
        table: "users",
        columns: ["userName"],
        message: 'unique constraint violated (table "users", code SQLITE_CONSTRAINT_UNIQUE)',
      },
    ],
    [
      "primary key",
      () => add(1, "bob"),
      { kind: "unique", nativeCode: "SQLITE_CONSTRAINT_PRIMARYKEY", columns: ["id"] },
    ],
    [
      "not null",
      () => add(2, null as never),
      { kind: "notNull", nativeCode: "SQLITE_CONSTRAINT_NOTNULL", columns: ["userName"] },
    ],
    [
      "check",
      () => add(2, "bob", -1),
      { kind: "check", nativeCode: "SQLITE_CONSTRAINT_CHECK", constraint: "users_age_check" },
    ],
    [
      "foreign key",
      () => db.insertInto("posts").values({ id: 2, authorId: 9 }).exec(),
      { kind: "foreignKey", nativeCode: "SQLITE_CONSTRAINT_FOREIGNKEY" },
    ],
    [
      "a trigger's RAISE",
      () => db.update("posts").set({ authorId: 1 }).allRows().exec(),
      { kind: "check", nativeCode: "SQLITE_CONSTRAINT_TRIGGER" },
    ],
    [
      "no such table",
      () => db.executeCompiled({ sql: "SELECT * FROM missing", params: [] }),
      { kind: "unknown", nativeCode: "SQLITE_ERROR" },
    ],
  ]

  it.each(cases)("%s", async (_name, run, said) => {
    const error = await rejection(run())
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ dialect: "sqlite", ...said })
    expect((error as DbError).cause).toHaveProperty("name", "SqliteError")
  })

  it("a database another connection has locked", async () => {
    other.exec("BEGIN IMMEDIATE")
    try {
      const error = await rejection(add(3, "eve"))
      expect(error).toMatchObject({ kind: "timeout", nativeCode: "SQLITE_BUSY" })
      expect(await rejection(db.transaction(async () => {}))).toMatchObject({
        kind: "timeout",
        sql: "BEGIN IMMEDIATE",
      })
    } finally {
      other.exec("ROLLBACK")
    }
  })
})
