import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidParameterError } from "../../src/errors.ts"
import { placeholder } from "../../src/index.ts"
import { integer, text, timestamp, uuid } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

let ids = 0
let stamps = 0
const calls = { id: 0, touched: 0 }

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    notes: {
      id: uuid()
        .notNull()
        .$defaultFn(() => {
          calls.id++
          return `id-${++ids}`
        })
        .primaryKey(),
      noteBody: text().notNull(),
      touchedAt: timestamp().$onUpdate(() => {
        calls.touched++
        return new Date(Date.UTC(2030, 0, ++stamps))
      }),
      rank: integer(),
    },
  },
})
const db = sumak({ dialect: pgDialect(), schema })

beforeEach(() => {
  ids = 0
  stamps = 0
  calls.id = calls.touched = 0
})

describe("$defaultFn in a compiled query", () => {
  const insert = () =>
    db
      .insertInto("notes")
      .values({ noteBody: placeholder("body") as never })
      .toCompiled<{ body: string }>()

  it("is a slot: not run when compiled, and the SQL shows a placeholder", () => {
    const compiled = insert()
    expect(calls.id).toBe(0)
    expect(compiled.sql).toBe('INSERT INTO "notes" ("note_body", "id") VALUES ($1, $2)')
    expect(calls.id).toBe(0)
  })

  it("is read at every call, per row", () => {
    const compiled = insert()
    expect(compiled({ body: "a" }).params).toEqual(["a", "id-1"])
    expect(compiled({ body: "b" }).params).toEqual(["b", "id-2"])
    expect(calls.id).toBe(2)
  })

  it("runs once per row of a multi-row insert, at each call", () => {
    const compiled = db
      .insertInto("notes")
      .values([
        { noteBody: placeholder("first") as never },
        { noteBody: placeholder("second") as never },
      ])
      .toCompiled<{ first: string; second: string }>()
    expect(compiled({ first: "a", second: "b" }).params).toEqual(["a", "id-1", "b", "id-2"])
    expect(compiled({ first: "c", second: "d" }).params).toEqual(["c", "id-3", "d", "id-4"])
  })

  it("an explicit value, a placeholder included, wins and the thunk never runs", () => {
    const compiled = db
      .insertInto("notes")
      .values({ id: placeholder("id") as never, noteBody: placeholder("body") as never })
      .toCompiled<{ id: string; body: string }>()
    expect(compiled({ id: "mine", body: "a" }).params).toEqual(["mine", "a"])
    expect(calls.id).toBe(0)
  })

  it("survives db.prepared() and leaves the builder's own toSQL() running the thunk", () => {
    const builder = db.insertInto("notes").values({ noteBody: placeholder("body") as never })
    const prepared = db.prepared(builder.toCompiled<{ body: string }>())
    expect(prepared({ body: "a" }).params).toEqual(["a", "id-1"])
    expect(prepared({ body: "b" }).params).toEqual(["b", "id-2"])
    expect(builder.toSQL().params[1]).toBe("id-3")
  })

  it("a thunk that returns undefined throws when the call reads it", () => {
    const broken = defineSchema({
      tables: {
        t: {
          id: integer()
            .notNull()
            .$defaultFn(() => undefined as never),
          n: text(),
        },
      },
    })
    const compiled = sumak({ dialect: pgDialect(), schema: broken })
      .insertInto("t")
      .values({ n: placeholder("n") as never })
      .toCompiled<{ n: string }>()
    expect(() => compiled({ n: "x" })).toThrow(InvalidParameterError)
    expect(() => compiled({ n: "x" })).toThrow('$defaultFn of "t.id" returned undefined')
  })
})

describe("$onUpdate in a compiled query", () => {
  it("is a slot read at each call, and the SQL shows a placeholder", () => {
    const compiled = db
      .update("notes")
      .set({ noteBody: placeholder("body") as never })
      .where(({ notes }) => notes.id.eq(placeholder("id") as never))
      .toCompiled<{ body: string; id: string }>()
    expect(calls.touched).toBe(0)
    expect(compiled.sql).toBe(
      'UPDATE "notes" SET "note_body" = $1, "touched_at" = $2 WHERE ("id" = $3)',
    )
    expect(calls.touched).toBe(0)
    expect(compiled({ body: "a", id: "x" }).params).toEqual(["a", "2030-01-01T00:00:00.000Z", "x"])
    expect(compiled({ body: "a", id: "x" }).params[1]).toBe("2030-01-02T00:00:00.000Z")
  })

  it("an upsert update reads it at each call", () => {
    const compiled = db
      .insertInto("notes")
      .values({ id: "k", noteBody: placeholder("body") as never })
      .onConflict(["id"])
      .doUpdate(({ excluded }) => ({ noteBody: excluded.noteBody }))
      .toCompiled<{ body: string }>()
    expect(compiled({ body: "a" }).params.at(-1)).toBe("2030-01-01T00:00:00.000Z")
    expect(compiled({ body: "a" }).params.at(-1)).toBe("2030-01-02T00:00:00.000Z")
  })
})
