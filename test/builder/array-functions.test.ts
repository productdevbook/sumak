import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import {
  array,
  arrayAppend,
  arrayCat,
  arrayContains,
  arrayLength,
  arrayPosition,
  arrayPositions,
  arrayPrepend,
  arrayRemove,
  arrayReplace,
  arrayToString,
  unnest,
} from "../../src/pg.ts"
import { column, val } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    posts: {
      id: serial().primaryKey(),
      title: text().notNull(),
      tags: text().notNull(),
      nums: integer().notNull(),
    },
  },
})

const tags = column<string[]>("tags")
const nums = column<number[]>("nums")

const NON_PG = [
  ["mysql", mysqlDialect()] as const,
  ["sqlite", sqliteDialect()] as const,
  ["mssql", mssqlDialect()] as const,
]

describe("arrayAppend — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits ARRAY_APPEND(arr, element) with the element bound", () => {
    const q = db
      .selectFrom("posts")
      .select({ updated: arrayAppend(tags, val("new")) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_APPEND("tags", $1)')
    expect(q.sql).toContain('AS "updated"')
    expect(q.params).toEqual(["new"])
  })

  it("uppercases the function name (STANDARD_FUNCTIONS path)", () => {
    const q = db
      .selectFrom("posts")
      .select({ x: arrayAppend(tags, val("x")) })
      .toSQL()
    expect(q.sql).toMatch(/ARRAY_APPEND\(/)
    expect(q.sql).not.toMatch(/array_append\(/)
  })

  it("composes with another array function as the inner array", () => {
    const q = db
      .selectFrom("posts")
      .select({ x: arrayAppend(arrayAppend(tags, val("a")), val("b")) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_APPEND(ARRAY_APPEND("tags", $1), $2)')
    expect(q.params).toEqual(["a", "b"])
  })
})

describe("arrayAppend — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: arrayAppend(tags, val("x")) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("arrayPrepend — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits ARRAY_PREPEND(element, arr) — note the reversed arg order", () => {
    const q = db
      .selectFrom("posts")
      .select({ x: arrayPrepend(val("first"), tags) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_PREPEND($1, "tags")')
    expect(q.params).toEqual(["first"])
  })
})

describe("arrayPrepend — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: arrayPrepend(val("x"), tags) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("arrayCat — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits ARRAY_CAT(arr1, arr2)", () => {
    const q = db
      .selectFrom("posts")
      .select({ merged: arrayCat(tags, array([val("a"), val("b")])) })
      .toSQL()
    expect(q.sql).toMatch(/ARRAY_CAT\("tags",\s*ARRAY\[/)
    expect(q.sql).toContain('AS "merged"')
  })
})

describe("arrayCat — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: arrayCat(tags, nums as unknown as typeof tags) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("arrayLength — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits ARRAY_LENGTH(arr, 1) with the default dimension", () => {
    const q = db
      .selectFrom("posts")
      .select({ n: arrayLength(tags) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_LENGTH("tags", 1)')
    expect(q.params).toEqual([])
  })

  it("emits the second dimension when passed explicitly", () => {
    const matrix = column<number[][]>("matrix")
    const q = db
      .selectFrom("posts")
      .select({ rows: arrayLength(matrix, 2) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_LENGTH("matrix", 2)')
  })
})

describe("arrayLength — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: arrayLength(tags) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("arrayPositions — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits ARRAY_POSITIONS(arr, element)", () => {
    const q = db
      .selectFrom("posts")
      .select({ hits: arrayPositions(tags, val("sql")) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_POSITIONS("tags", $1)')
    expect(q.params).toEqual(["sql"])
  })
})

describe("arrayPositions — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: arrayPositions(tags, val("x")) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("arrayPosition — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits ARRAY_POSITION(arr, element)", () => {
    const q = db
      .selectFrom("posts")
      .select({ idx: arrayPosition(tags, val("sql")) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_POSITION("tags", $1)')
    expect(q.params).toEqual(["sql"])
  })
})

describe("arrayPosition — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: arrayPosition(tags, val("x")) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("arrayRemove — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits ARRAY_REMOVE(arr, element)", () => {
    const q = db
      .selectFrom("posts")
      .select({ cleaned: arrayRemove(tags, val("draft")) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_REMOVE("tags", $1)')
    expect(q.params).toEqual(["draft"])
  })
})

describe("arrayRemove — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: arrayRemove(tags, val("x")) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("arrayReplace — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits ARRAY_REPLACE(arr, find, replacement)", () => {
    const q = db
      .selectFrom("posts")
      .select({ x: arrayReplace(tags, val("old"), val("new")) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_REPLACE("tags", $1, $2)')
    expect(q.params).toEqual(["old", "new"])
  })
})

describe("arrayReplace — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: arrayReplace(tags, val("a"), val("b")) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("arrayToString — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits ARRAY_TO_STRING(arr, sep) without the optional null-string", () => {
    const q = db
      .selectFrom("posts")
      .select({ csv: arrayToString(tags, val(",")) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_TO_STRING("tags", $1)')
    expect(q.params).toEqual([","])
  })

  it("includes the third null-string arg when provided", () => {
    const q = db
      .selectFrom("posts")
      .select({ csv: arrayToString(tags, val(","), val("NULL")) })
      .toSQL()
    expect(q.sql).toContain('ARRAY_TO_STRING("tags", $1, $2)')
    expect(q.params).toEqual([",", "NULL"])
  })
})

describe("arrayToString — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: arrayToString(tags, val(",")) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("unnest — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("emits UNNEST(arr) as a SELECT projection", () => {
    const q = db
      .selectFrom("posts")
      .select({ tag: unnest(tags) })
      .toSQL()
    expect(q.sql).toContain('UNNEST("tags")')
    expect(q.sql).toContain('AS "tag"')
  })

  it("uppercases UNNEST (STANDARD_FUNCTIONS path)", () => {
    const q = db
      .selectFrom("posts")
      .select({ tag: unnest(tags) })
      .toSQL()
    expect(q.sql).toMatch(/UNNEST\(/)
    expect(q.sql).not.toMatch(/unnest\(/)
  })
})

describe("unnest — non-PG dialects throw", () => {
  it.each(NON_PG)("throws UnsupportedDialectFeatureError on %s", (_name, dialect) => {
    const db = sumak({ dialect, schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: unnest(tags) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("array function builders compose with the @>/<@/&& operators", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("uses ARRAY_APPEND output as the RHS of @>", () => {
    const q = db
      .selectFrom("posts")
      .selectAll()
      .where(() => arrayContains(tags, arrayAppend(tags, val("extra"))))
      .toSQL()
    expect(q.sql).toContain("@>")
    expect(q.sql).toContain("ARRAY_APPEND")
  })
})
