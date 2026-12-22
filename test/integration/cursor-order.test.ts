import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteStreams } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

const schema = defineSchema({
  tables: { items: { id: serial().primaryKey(), name: text().notNull() } },
})

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL);
    INSERT INTO items (name) VALUES ('a'), ('b'), ('c'), ('d'), ('e'), ('f'), ('g');
  `)
})

const open = () => sumak({ dialect: pgDialect(), driver: pgliteStreams(pg), schema })

describe("cursor pages over seven rows, three at a time", () => {
  it("an after page and a before page list their rows in the same order", async () => {
    const db = open()
    const page = (arg: { after?: number; before?: number }) =>
      db
        .selectFrom("items")
        .select("id")
        .cursor(({ items }) => items.id, { ...arg, limit: 3 })
        .many()
    expect(await page({})).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
    expect(await page({ after: 3 })).toEqual([{ id: 4 }, { id: 5 }, { id: 6 }])
    expect(await page({ after: 6 })).toEqual([{ id: 7 }])
    expect(await page({ before: 7 })).toEqual([{ id: 4 }, { id: 5 }, { id: 6 }])
    expect(await page({ before: 4 })).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
    expect(await page({ before: 2 })).toEqual([{ id: 1 }])
  })

  it("a descending key reads the same way from either side", async () => {
    const db = open()
    const page = (arg: { after?: number; before?: number }) =>
      db
        .selectFrom("items")
        .select("id")
        .cursor(({ items }) => items.id.desc(), { ...arg, limit: 3 })
        .many()
    expect(await page({ after: 7 })).toEqual([{ id: 6 }, { id: 5 }, { id: 4 }])
    expect(await page({ before: 3 })).toEqual([{ id: 6 }, { id: 5 }, { id: 4 }])
  })

  it("first() and stream() follow the same order", async () => {
    const db = open()
    const back = () =>
      db
        .selectFrom("items")
        .select("id")
        .cursor(({ items }) => items.id, { before: 7, limit: 3 })
    expect(await back().first()).toEqual({ id: 4 })
    const streamed: unknown[] = []
    for await (const row of back().stream()) streamed.push(row)
    expect(streamed).toEqual([{ id: 4 }, { id: 5 }, { id: 6 }])
  })
})
