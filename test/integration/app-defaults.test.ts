import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { placeholder } from "../../src/index.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { integer, text, timestamp, uuid } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite
let n = 0
let tick = 0

const tables = {
  app_notes: {
    id: uuid()
      .notNull()
      .$defaultFn(() => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`)
      .primaryKey(),
    noteBody: text().notNull(),
    editCount: integer()
      .notNull()
      .defaultTo(0)
      .$onUpdate(() => 99),
    touchedAt: timestamp().$onUpdate(() => new Date(Date.UTC(2031, 0, ++tick))),
  },
}
const schema = defineSchema({ casing: "snake_case", tables })

beforeAll(async () => {
  pg = await sharedPglite()
})

afterAll(async () => {
  await pg?.close()
})

describe("application-side defaults on PGlite", () => {
  it("fills the id per row, and an explicit id wins", async () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
    await applyMigration(db, {}, schema)
    const rows = await db
      .insertInto("app_notes")
      .values([
        { noteBody: "a" },
        { noteBody: "b" },
        { id: "11111111-1111-4111-8111-111111111111", noteBody: "c" },
      ])
      .returning("id", "noteBody")
      .many()
    expect(rows.map((r) => r.id)).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      "11111111-1111-4111-8111-111111111111",
    ])
  })

  it("appends the SET of an UPDATE, and the one the caller wrote wins", async () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
    const updated = await db
      .update("app_notes")
      .set({ noteBody: "A" })
      .where(({ app_notes }) => app_notes.noteBody.eq("a"))
      .returning("editCount", "touchedAt")
      .one()
    expect(updated.editCount).toBe(99)
    expect(updated.touchedAt).toBeInstanceOf(Date)
    expect((updated.touchedAt as Date).getUTCFullYear()).toBe(2031)

    const explicit = await db
      .update("app_notes")
      .set({ noteBody: "B", editCount: 5 })
      .where(({ app_notes }) => app_notes.noteBody.eq("b"))
      .returning("editCount")
      .one()
    expect(explicit.editCount).toBe(5)
  })

  it("an upsert update gets it too", async () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
    const row = await db
      .insertInto("app_notes")
      .values({ id: "11111111-1111-4111-8111-111111111111", noteBody: "again" })
      .onConflict(["id"])
      .doUpdate(({ excluded }) => ({ noteBody: excluded.noteBody }))
      .returning("noteBody", "editCount")
      .one()
    expect(row).toEqual({ noteBody: "again", editCount: 99 })
  })

  it("a compiled insert reads the thunk at every call", async () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
    const insert = db
      .insertInto("app_notes")
      .values({ noteBody: placeholder("body") as never })
      .returning("id")
      .toCompiled<{ body: string }>()
    const first = await insert.one({ body: "x" })
    const second = await insert.one({ body: "y" })
    expect(first.id).not.toBe(second.id)
  })
})
