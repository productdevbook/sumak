import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { placeholder } from "../../src/index.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void }

let n = 0
const schema = defineSchema({
  casing: "snake_case",
  tables: {
    app_notes: {
      id: text()
        .notNull()
        .$defaultFn(() => `note-${++n}`)
        .primaryKey(),
      noteBody: text().notNull(),
      editCount: integer()
        .notNull()
        .defaultTo(0)
        .$onUpdate(() => 99),
    },
  },
})

let raw: BetterSqlite3Database & { close(): void }
let db: ReturnType<typeof open>

function open(database: BetterSqlite3Database) {
  return sumak({ dialect: liveSqliteDialect(), driver: betterSqlite3Driver(database), schema })
}

beforeEach(() => {
  n = 0
  raw = new Database(":memory:")
  raw.exec(
    "CREATE TABLE app_notes (id TEXT PRIMARY KEY NOT NULL, note_body TEXT NOT NULL, edit_count INTEGER NOT NULL DEFAULT 0)",
  )
  db = open(raw)
})

afterEach(() => {
  raw.close()
})

describe("application-side defaults on SQLite", () => {
  it("fills the id per row and the explicit one wins", async () => {
    await db
      .insertInto("app_notes")
      .values([{ noteBody: "a" }, { noteBody: "b" }, { id: "mine", noteBody: "c" }])
      .exec()
    const rows = await db.selectFrom("app_notes").select("id", "noteBody").many()
    expect(rows).toEqual([
      { id: "note-1", noteBody: "a" },
      { id: "note-2", noteBody: "b" },
      { id: "mine", noteBody: "c" },
    ])
  })

  it("appends the SET of an UPDATE and of an upsert update", async () => {
    await db.insertInto("app_notes").values({ noteBody: "a" }).exec()
    await db
      .update("app_notes")
      .set({ noteBody: "A" })
      .where(({ app_notes }) => app_notes.id.eq("note-1"))
      .exec()
    expect((await db.selectFrom("app_notes").select("editCount").one()).editCount).toBe(99)
    await db
      .update("app_notes")
      .set({ editCount: 1 })
      .where(({ app_notes }) => app_notes.id.eq("note-1"))
      .exec()
    expect((await db.selectFrom("app_notes").select("editCount").one()).editCount).toBe(1)
    await db
      .insertInto("app_notes")
      .values({ id: "note-1", noteBody: "again" })
      .onConflict(["id"])
      .doUpdate(({ excluded }) => ({ noteBody: excluded.noteBody }))
      .exec()
    expect((await db.selectFrom("app_notes").select("editCount").one()).editCount).toBe(99)
  })

  it("a compiled insert reads the thunk at every call", async () => {
    const insert = db
      .insertInto("app_notes")
      .values({ noteBody: placeholder("body") as never })
      .toCompiled<{ body: string }>()
    await insert.run({ body: "x" })
    await insert.run({ body: "y" })
    const ids = (await db.selectFrom("app_notes").select("id").many()).map((r) => r.id)
    expect(ids).toEqual(["note-1", "note-2"])
  })
})
