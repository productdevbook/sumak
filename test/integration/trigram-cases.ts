import { beforeAll, describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import type { Expression } from "../../src/query/expression.ts"
import {
  trigramDistance,
  trigramSimilar,
  trigramSimilarity,
  trigramStrictWordDistance,
  trigramStrictWordSimilar,
  trigramStrictWordSimilarity,
  trigramWordDistance,
  trigramWordSimilar,
  trigramWordSimilarity,
} from "../../src/query/trigram.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    trg_phrases: defineTable(
      "trg_phrases",
      { id: integer().primaryKey(), phrase: text() },
      {
        indexes: [
          {
            name: "trg_phrases_gist",
            columns: [{ column: "phrase", opclass: "gist_trgm_ops" }],
            using: "gist",
          },
          {
            name: "trg_phrases_gin",
            columns: [{ column: "phrase", opclass: "gin_trgm_ops" }],
            using: "gin",
          },
        ],
      },
    ),
  },
})

/** Runs on a database with `pg_trgm`; the numbers are those of its documentation. */
export function trigramCases(open: () => { dialect: Dialect<"pg">; driver: Driver }): void {
  const db = () => sumak({ ...open(), schema })

  beforeAll(async () => {
    for (const q of generateDDL(db())) await open().driver.execute(q.sql, q.params)
    await db()
      .insertInto("trg_phrases")
      .values([
        { id: 1, phrase: "two words" },
        { id: 2, phrase: "words" },
        { id: 3, phrase: "banana" },
        { id: 4, phrase: null },
      ])
      .exec()
  })

  describe("pg_trgm", () => {
    const predicates: [
      string,
      (text: Expression<string | null>, word: string) => Expression<any>,
    ][] = [
      ["%", trigramSimilar],
      ["%>", trigramWordSimilar],
      ["%>>", trigramStrictWordSimilar],
    ]
    it.each(predicates)("%s finds the similar rows", async (_operator, similar) => {
      const rows = await db()
        .selectFrom("trg_phrases")
        .select("id")
        .where(({ trg_phrases }) => similar(trg_phrases.phrase, "word"))
        .orderBy("id")
        .many()
      expect(rows).toEqual([{ id: 1 }, { id: 2 }])
    })

    it("the measures are numbers, and null for a null text", async () => {
      const rows = await db()
        .selectFrom("trg_phrases")
        .select(({ trg_phrases: { phrase } }) => ({
          similar: trigramSimilar(phrase, "word"),
          similarity: trigramSimilarity(phrase, "word"),
          word: trigramWordSimilarity(phrase, "word"),
          strict: trigramStrictWordSimilarity(phrase, "word"),
          distance: trigramDistance(phrase, "word"),
          wordDistance: trigramWordDistance(phrase, "word"),
          strictDistance: trigramStrictWordDistance(phrase, "word"),
        }))
        .where(({ trg_phrases }) => trg_phrases.id.in([1, 4]))
        .orderBy("id")
        .many()
      expect(rows).toEqual([
        {
          similar: true,
          similarity: expect.closeTo(4 / 11, 4),
          word: expect.closeTo(0.8, 4),
          strict: expect.closeTo(0.571429, 4),
          distance: expect.closeTo(7 / 11, 4),
          wordDistance: expect.closeTo(0.2, 4),
          strictDistance: expect.closeTo(0.428571, 4),
        },
        {
          similar: null,
          similarity: null,
          word: null,
          strict: null,
          distance: null,
          wordDistance: null,
          strictDistance: null,
        },
      ])
    })

    it("an ascending distance puts the nearest first", async () => {
      const rows = await db()
        .selectFrom("trg_phrases")
        .select("id")
        .where(({ trg_phrases }) => trg_phrases.phrase.isNull({ negate: true }))
        .orderBy(({ trg_phrases }) => trigramDistance(trg_phrases.phrase, "word"))
        .many()
      expect(rows).toEqual([{ id: 2 }, { id: 1 }, { id: 3 }])
    })

    it("the GiST index serves the order and the filter", async () => {
      const { driver } = open()
      const query = db()
        .selectFrom("trg_phrases")
        .select("id")
        .where(({ trg_phrases }) => trigramSimilar(trg_phrases.phrase, "word"))
        .orderBy(({ trg_phrases }) => trigramDistance(trg_phrases.phrase, "word"))
        .toSQL()
      await driver.execute("SET enable_seqscan = off", [])
      await driver.execute("SET enable_bitmapscan = off", [])
      const plan = await driver.query(`EXPLAIN ${query.sql}`, query.params)
      await driver.execute("RESET enable_seqscan", [])
      await driver.execute("RESET enable_bitmapscan", [])
      const text = plan.map((row) => String(row["QUERY PLAN"])).join("\n")
      expect(text).toContain("trg_phrases_gist")
      expect(text).toContain("Order By")
    })

    it("the operator classes read back from the database, so there is no step", async () => {
      const live = await readLiveSchema(db(), schema)
      expect(diffSchemas(live.before, schema)).toEqual([])
    })
  })
}
