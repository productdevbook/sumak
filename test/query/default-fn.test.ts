import { beforeEach, describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidParameterError } from "../../src/errors.ts"
import { softDelete } from "../../src/plugin/factories.ts"
import { integer, text, timestamp, uuid } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

let ids = 0
let stamps = 0
const calls = { id: 0, nick: 0, touched: 0 }
const at = (n: number): string => new Date(Date.UTC(2030, 0, n)).toISOString()

const tables = {
  notes: {
    id: uuid()
      .notNull()
      .$defaultFn(() => {
        calls.id++
        return `id-${++ids}`
      })
      .primaryKey(),
    noteBody: text().notNull(),
    nickName: text().$defaultFn(() => {
      calls.nick++
      return "anon"
    }),
    editCount: integer()
      .notNull()
      .defaultTo(0)
      .$defaultFn(() => 7),
    touchedAt: timestamp().$onUpdate(() => {
      calls.touched++
      return new Date(at(++stamps))
    }),
    deletedAt: timestamp(),
  },
}
const schema = defineSchema({ casing: "snake_case", tables })
const pg = sumak({ dialect: pgDialect(), schema })

beforeEach(() => {
  ids = 0
  stamps = 0
  calls.id = calls.nick = calls.touched = 0
})

describe("$defaultFn", () => {
  it("supplies the value of a row that lacks the column, once per row", () => {
    expect(
      pg
        .insertInto("notes")
        .values([{ noteBody: "a" }, { noteBody: "b" }])
        .toSQL(),
    ).toEqual({
      sql: 'INSERT INTO "notes" ("note_body", "id", "nick_name", "edit_count") VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)',
      params: ["a", "id-1", "anon", 7, "b", "id-2", "anon", 7],
    })
    expect(calls).toMatchObject({ id: 2, nick: 2 })
  })

  it("an explicit value wins, null and the database default included", () => {
    expect(
      pg
        .insertInto("notes")
        .values({ id: "mine", noteBody: "a", nickName: null, editCount: 3 })
        .toSQL(),
    ).toEqual({
      sql: 'INSERT INTO "notes" ("id", "note_body", "nick_name", "edit_count") VALUES ($1, $2, $3, $4)',
      params: ["mine", "a", null, 3],
    })
    expect(calls).toMatchObject({ id: 0, nick: 0 })
  })

  it("a key whose value is undefined counts as absent", () => {
    expect(
      pg.insertInto("notes").values({ noteBody: "a", nickName: undefined }).toSQL().params,
    ).toEqual(["a", "id-1", "anon", 7])
  })

  it("rows are completed one by one, so each takes the thunks of its own gaps", () => {
    expect(
      pg
        .insertInto("notes")
        .values([
          { id: "x", noteBody: "a" },
          { noteBody: "b", nickName: "bee" },
        ])
        .toSQL(),
    ).toEqual({
      sql: 'INSERT INTO "notes" ("id", "note_body", "nick_name", "edit_count") VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)',
      params: ["x", "a", "anon", 7, "id-1", "b", "bee", 7],
    })
  })

  it("rows with the same columns in another order keep their values", () => {
    expect(
      pg
        .insertInto("notes")
        .values([
          { id: "x", noteBody: "a", nickName: "n", editCount: 1 },
          { editCount: 2, nickName: "m", noteBody: "b", id: "y" },
        ])
        .toSQL().params,
    ).toEqual(["x", "a", "n", 1, "y", "b", "m", 2])
    expect(calls).toMatchObject({ id: 0, nick: 0 })
  })

  it("never runs when the builder is made, and runs again at every call", () => {
    const query = pg.insertInto("notes").values({ noteBody: "a" })
    expect(calls.id).toBe(0)
    expect(query.toSQL().params).toEqual(["a", "id-1", "anon", 7])
    expect(query.toSQL().params).toEqual(["a", "id-2", "anon", 7])
    expect(query.build()).not.toBe(query.build())
    expect(calls.id).toBe(4)
  })

  it("a thunk returning undefined throws InvalidParameterError naming the column", () => {
    const broken = defineSchema({
      tables: {
        t: {
          id: integer()
            .notNull()
            .$defaultFn(() => undefined as never),
        },
      },
    })
    const query = sumak({ dialect: pgDialect(), schema: broken }).insertInto("t").defaultValues()
    expect(query.toSQL().sql).toBe('INSERT INTO "t" DEFAULT VALUES')
    const values = sumak({ dialect: pgDialect(), schema: broken })
      .insertInto("t")
      .values({} as never)
    expect(() => values.toSQL()).toThrow(InvalidParameterError)
    expect(() => values.toSQL()).toThrow('$defaultFn of "t.id" returned undefined')
    expect(() => values.toSQL()).not.toThrow(/undefined\)/)
  })

  it("a thunk that throws propagates unchanged", () => {
    const boom = new Error("boom")
    const failing = defineSchema({
      tables: {
        t: {
          id: integer()
            .notNull()
            .$defaultFn(() => {
              throw boom
            }),
        },
      },
    })
    const db = sumak({ dialect: pgDialect(), schema: failing })
    expect(() =>
      db
        .insertInto("t")
        .values({} as never)
        .toSQL(),
    ).toThrow(boom)
  })

  it("does not run for INSERT ... SELECT or DEFAULT VALUES", () => {
    const select = pg
      .insertInto("notes")
      .fromSelect(
        ["noteBody"],
        pg.selectFrom("notes").select(({ notes }) => ({ noteBody: notes.noteBody })),
      )
      .toSQL()
    expect(select.sql).toBe(
      'INSERT INTO "notes" ("note_body") SELECT "note_body" AS "noteBody" FROM "notes"',
    )
    expect(pg.insertInto("notes").defaultValues().toSQL().sql).toBe(
      'INSERT INTO "notes" DEFAULT VALUES',
    )
    expect(calls).toMatchObject({ id: 0, nick: 0 })
  })

  it("runs for every dialect", () => {
    for (const dialect of [sqliteDialect(), mysqlDialect()]) {
      const db = sumak({ dialect: dialect as never, schema })
      expect((db.insertInto("notes") as any).values({ noteBody: "a" }).toSQL().params).toEqual([
        "a",
        "id-1",
        "anon",
        7,
      ])
      ids = 0
    }
  })

  it("is allowed next to a database default: the thunk wins when the call omits the column", () => {
    expect(pg.insertInto("notes").values({ noteBody: "a" }).toSQL().params.at(-1)).toBe(7)
  })

  it("returns the value, which is the one the statement carries", () => {
    expect(pg.insertInto("notes").values({ noteBody: "a" }).returning("id").toSQL().params).toEqual(
      ["a", "id-1", "anon", 7],
    )
  })
})

describe("$onUpdate", () => {
  it("is appended to every UPDATE that does not set the column", () => {
    expect(
      pg
        .update("notes")
        .set({ noteBody: "b" })
        .where(({ notes }) => notes.id.eq("x"))
        .toSQL(),
    ).toEqual({
      sql: 'UPDATE "notes" SET "note_body" = $1, "touched_at" = $2 WHERE ("id" = $3)',
      params: ["b", at(1), "x"],
    })
  })

  it("an explicit value wins, and so does a value set by a later set()", () => {
    const query = pg
      .update("notes")
      .set({ touchedAt: at(20) })
      .set({ noteBody: "b" })
      .where(({ notes }) => notes.id.eq("x"))
    expect(query.toSQL().params).toEqual([at(20), "b", "x"])
    expect(calls.touched).toBe(0)
  })

  it("runs at every call and not when the builder is made", () => {
    const query = pg
      .update("notes")
      .set({ noteBody: "b" })
      .where(({ notes }) => notes.id.eq("x"))
    expect(calls.touched).toBe(0)
    expect(query.toSQL().params[1]).toEqual(at(1))
    expect(query.toSQL().params[1]).toEqual(at(2))
  })

  it("is appended to the update of an upsert, and to ON DUPLICATE KEY UPDATE", () => {
    const upsert = (db: typeof pg) =>
      db
        .insertInto("notes")
        .values({ id: "x", noteBody: "a" })
        .onConflict(["id"])
        .doUpdate(({ excluded }) => ({ noteBody: excluded.noteBody }))
        .toSQL()
    expect(upsert(pg).sql).toBe(
      'INSERT INTO "notes" ("id", "note_body", "nick_name", "edit_count") VALUES ($1, $2, $3, $4) ON CONFLICT ("id") DO UPDATE SET "note_body" = "excluded"."note_body", "touched_at" = $5',
    )
    const my = sumak({ dialect: mysqlDialect(), schema })
    expect((upsert(my as never) as { sql: string }).sql).toBe(
      "INSERT INTO `notes` (`id`, `note_body`, `nick_name`, `edit_count`) VALUES (?, ?, ?, ?) AS `new` ON DUPLICATE KEY UPDATE `note_body` = `new`.`note_body`, `touched_at` = ?",
    )
  })

  it("does not touch an upsert that does nothing, or a DELETE", () => {
    expect(
      pg
        .insertInto("notes")
        .values({ id: "x", noteBody: "a" })
        .onConflict(["id"])
        .doNothing()
        .toSQL().sql,
    ).toContain("DO NOTHING")
    expect(
      pg
        .deleteFrom("notes")
        .where(({ notes }) => notes.id.eq("x"))
        .toSQL().sql,
    ).toBe('DELETE FROM "notes" WHERE ("id" = $1)')
    expect(calls.touched).toBe(0)
  })

  it("is appended to a MERGE update", () => {
    const sql = pg
      .mergeInto("notes")
      .using("notes", "src", ({ notes, src }) => notes.id.eq(src.id))
      .whenMatched()
      .update({ noteBody: "z" })
      .toSQL()
    expect(sql.sql).toContain('WHEN MATCHED THEN UPDATE SET "note_body" = $1, "touched_at" = $2')
  })

  it("is run by softDelete() and restore(), which are UPDATEs", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [softDelete({ tables: ["notes"], column: "deletedAt" })],
    })
    const sql = db
      .softDelete("notes")
      .where(({ notes }) => notes.id.eq("x"))
      .toSQL()
    expect(sql.sql).toContain('SET "deleted_at" = CURRENT_TIMESTAMP, "touched_at" = $1')
    expect(sql.params[0]).toEqual(at(1))
  })
})
