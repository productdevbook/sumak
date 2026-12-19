import { describe, expect, it } from "vitest"

import { compileDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { citext, vector } from "../../src/schema/pg-types.ts"
import { sumak } from "../../src/sumak.ts"

function steps(before: unknown, after: unknown, options?: Parameters<typeof diffSchemas>[2]) {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
  return diffSchemas(before as never, after as never, options).map(
    (n) => (compileDDL(db, n as Parameters<typeof compileDDL>[1]) as { sql: string }).sql,
  )
}

const table = (columns: Record<string, unknown>) =>
  defineSchema({
    casing: "snake_case",
    tables: { doc_chunks: { id: serial().primaryKey(), ...columns } as never },
  })

describe("diffSchemas() on PostgreSQL column types", () => {
  it("vector(1536) to vector(768) is an ALTER COLUMN under the database name", () => {
    expect(steps(table({ chunkVec: vector(1536) }), table({ chunkVec: vector(768) }))).toEqual([
      'ALTER TABLE "doc_chunks" ALTER COLUMN "chunk_vec" SET DATA TYPE vector(768)',
    ])
  })

  it("the same vector size is no step", () => {
    expect(steps(table({ chunkVec: vector(768) }), table({ chunkVec: vector(768) }))).toEqual([])
  })

  it("a USING comes only from typeMigrations", () => {
    expect(
      steps(table({ chunkVec: vector(4) }), table({ chunkVec: vector(2) }), {
        typeMigrations: { "doc_chunks.chunk_vec": { using: sql`chunk_vec::text::vector(2)` } },
      }),
    ).toEqual([
      'ALTER TABLE "doc_chunks" ALTER COLUMN "chunk_vec" SET DATA TYPE vector(2) USING chunk_vec::text::vector(2)',
    ])
  })

  it("a scalar becoming an array, and the dimensions of an array, are steps", () => {
    expect(steps(table({ tagList: text() }), table({ tagList: text().array() }))).toEqual([
      'ALTER TABLE "doc_chunks" ALTER COLUMN "tag_list" SET DATA TYPE text[]',
    ])
    expect(steps(table({ grid: integer().array() }), table({ grid: integer().array(2) }))).toEqual([
      'ALTER TABLE "doc_chunks" ALTER COLUMN "grid" SET DATA TYPE integer[][]',
    ])
    expect(steps(table({ grid: integer().array(2) }), table({ grid: integer().array(2) }))).toEqual(
      [],
    )
  })

  it("a text column to citext is a step", () => {
    expect(steps(table({ nameCol: text() }), table({ nameCol: citext() }))).toEqual([
      'ALTER TABLE "doc_chunks" ALTER COLUMN "name_col" SET DATA TYPE citext',
    ])
  })

  it("an array default is a PostgreSQL array literal", () => {
    const col = (value: unknown[]) =>
      table({
        tagList: text()
          .notNull()
          .array()
          .defaultTo(value as never),
      })
    expect(steps(table({}), col(["a", 'q"x\\', "it's"]))).toEqual([
      'ALTER TABLE "doc_chunks" ADD COLUMN "tag_list" text[] NOT NULL DEFAULT \'{"a","q\\"x\\\\","it\'\'s"}\'',
    ])
    expect(steps(table({}), col([]))).toEqual([
      'ALTER TABLE "doc_chunks" ADD COLUMN "tag_list" text[] NOT NULL DEFAULT \'{}\'',
    ])
    expect(
      steps(
        table({}),
        col([
          [1, null],
          [2, 3],
        ]),
      ),
    ).toEqual([
      'ALTER TABLE "doc_chunks" ADD COLUMN "tag_list" text[] NOT NULL DEFAULT \'{{1,NULL},{2,3}}\'',
    ])
  })

  it("adds an array column with its brackets", () => {
    const after = table({
      tagList: text()
        .notNull()
        .array()
        .defaultTo(sql`'{}'`),
    })
    expect(steps(table({}), after)).toEqual([
      'ALTER TABLE "doc_chunks" ADD COLUMN "tag_list" text[] NOT NULL DEFAULT \'{}\'',
    ])
  })
})
