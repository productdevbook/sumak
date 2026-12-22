import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidSchemaError, RowScopeError } from "../../src/errors.ts"
import { multiTenant, sql } from "../../src/index.ts"
import { DestructiveMigrationError } from "../../src/migrate/diff.ts"
import { lintPlan } from "../../src/migrate/lint.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { schemaOfSnapshot, serializeSchema, stableJson } from "../../src/migrate/snapshot.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { AnySchema } from "../../src/schema/define-schema.ts"
import type { IndexDef } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const base = defineSchema({
  tables: { posts: { id: serial().primaryKey(), userId: integer(), title: text() } },
})
const db = sumak({ dialect: pgDialect(), schema: base })
const views = (indexes?: readonly IndexDef[], column: "userId" | "title" = "userId") =>
  base.views(({ db: root, materialized }) => ({
    authors: materialized(
      root.selectFrom("posts").select(column),
      indexes === undefined ? {} : { indexes: indexes as never },
    ),
  }))
const steps = (before: AnySchema, after: AnySchema, opts: MigrationOptions = {}): string[] =>
  planMigration(db, before, after, opts).steps.map((s) => s.sql)

const byUser: IndexDef = { name: "authors_user", columns: ["userId"], unique: true }
const VIEW = 'CREATE MATERIALIZED VIEW "authors" AS SELECT "userId" FROM "posts"'
const INDEX = 'CREATE UNIQUE INDEX "authors_user" ON "authors" ("userId")'

describe("the indexes of a materialized view", () => {
  it("are created after the view", () => {
    expect(steps(base, views([byUser]))).toEqual([VIEW, INDEX])
  })

  it("take every option of an index", () => {
    const index: IndexDef = {
      name: "ix",
      columns: [{ expression: sql`"userId" % 10`, direction: "desc" }],
      using: "btree",
      where: '"userId" > 5',
      include: ["userId"],
    }
    expect(steps(base, views([index]))[1]).toBe(
      'CREATE INDEX "ix" ON "authors" USING btree (("userId" % 10) DESC) INCLUDE ("userId") WHERE "userId" > 5',
    )
  })

  it("change without a rebuild of the view", () => {
    expect(steps(views(), views([byUser]))).toEqual([INDEX])
    expect(steps(views([byUser]), views([byUser]))).toEqual([])
    const plain = { name: "authors_user", columns: ["userId"] }
    expect(() => steps(views([byUser]), views([plain]))).toThrow(DestructiveMigrationError)
    expect(steps(views([byUser]), views([plain]), { allowDestructive: true })).toEqual([
      'DROP INDEX IF EXISTS "authors_user"',
      'CREATE INDEX "authors_user" ON "authors" ("userId")',
    ])
    expect(steps(views([byUser]), views([]), { allowDestructive: true })).toEqual([
      'DROP INDEX IF EXISTS "authors_user"',
    ])
  })

  it("come back when the view is rebuilt", () => {
    const byTitle: IndexDef = { name: "authors_title", columns: ["title"] }
    expect(steps(views([byUser]), views([byTitle], "title"))).toEqual([
      'DROP MATERIALIZED VIEW IF EXISTS "authors"',
      'CREATE MATERIALIZED VIEW "authors" AS SELECT "title" FROM "posts"',
      'CREATE INDEX "authors_title" ON "authors" ("title")',
    ])
  })

  it("are built concurrently on a view that exists, and plain on a new one", () => {
    const concurrent = { ...byUser, concurrently: true }
    expect(steps(views(), views([concurrent]))).toEqual([
      'CREATE UNIQUE INDEX CONCURRENTLY "authors_user" ON "authors" ("userId")',
    ])
    expect(steps(views(), views([byUser]), { concurrentIndexes: true })).toEqual([
      'CREATE UNIQUE INDEX CONCURRENTLY "authors_user" ON "authors" ("userId")',
    ])
    expect(steps(base, views([concurrent]), { concurrentIndexes: true })).toEqual([VIEW, INDEX])
  })

  it("get lint findings on a view that exists only", () => {
    const found = (before: AnySchema): string[] =>
      lintPlan(planMigration(db, before, views([byUser])), { dialect: pgDialect() }).map(
        (f) => `${f.code}: ${f.message}`,
      )
    expect(found(base)).toEqual([])
    expect(found(views())).toEqual([
      "index-not-concurrent: a refresh of authors waits until the index authors_user is built",
      "add-unique: the unique index authors_user on authors fails if the rows have duplicates, and so does a later refresh",
    ])
  })

  it("survive a snapshot", () => {
    const full = views([
      byUser,
      {
        name: "ix",
        columns: [{ expression: sql`"userId" % 10` }],
        where: sql<boolean>`"userId" > 5`,
      },
    ])
    const stored = JSON.parse(stableJson(serializeSchema(full, pgDialect()))) as ReturnType<
      typeof serializeSchema
    >
    expect(planMigration(db, stored, full).steps).toEqual([])
    expect(steps(base, schemaOfSnapshot(stored))).toEqual(steps(base, full))
    expect(
      planMigration(db, stored, views([byUser]), { allowDestructive: true }).steps.map(
        (s) => s.sql,
      ),
    ).toEqual(['DROP INDEX IF EXISTS "ix"'])
  })

  it("name the columns by the casing of the schema", () => {
    const cased = defineSchema({
      casing: "snake_case",
      tables: { posts: { id: serial().primaryKey(), userId: integer() } },
    })
    const after = cased.views(({ db: root, materialized }) => ({
      authors: materialized(root.selectFrom("posts").select("userId"), {
        indexes: [
          { name: "authors_user", columns: ["userId", { column: "userId", direction: "desc" }] },
        ],
      }),
    }))
    expect(steps(cased, after)[1]).toBe(
      'CREATE INDEX "authors_user" ON "authors" ("user_id", "user_id" DESC)',
    )
  })

  it("know the columns of the view", () => {
    base.views(({ db: root, materialized, fromSql }) => ({
      typed: materialized(root.selectFrom("posts").select("userId"), {
        // @ts-expect-error: the view has no title
        indexes: [{ name: "a", columns: ["title"] }],
      }),
      included: materialized(root.selectFrom("posts").select("userId"), {
        // @ts-expect-error: the view has no title
        indexes: [{ name: "b", columns: ["userId"], include: ["title"] }],
      }),
      raw: materialized(fromSql(sql`SELECT 1 AS x`), { indexes: [{ name: "c", columns: ["x"] }] }),
    }))
  })

  it("are refused on a plain view, twice under one name and without a key", () => {
    const [view] = Object.values(views([byUser]).objects.views)
    expect(() =>
      defineSchema({
        tables: base.tables,
        views: { authors: { ...view!, materialized: false } },
      }),
    ).toThrow(/only a materialized view can have/)
    expect(() => views([byUser, byUser])).toThrow(/listed twice/)
    expect(() => views([{ name: "x", columns: [{ direction: "desc" }] }])).toThrow(
      InvalidSchemaError,
    )
  })

  it("print no statement where materialized views do not exist", () => {
    const mysql = sumak({ dialect: mysqlDialect(), schema: base })
    expect(() => planMigration(mysql, base, views([byUser]))).toThrow(/MATERIALIZED VIEW/i)
  })

  it("do not get past the row scoping of what the view reads", () => {
    const schema = base.views(({ db: root, materialized, fromSql }) => ({
      authors: materialized(root.selectFrom("posts").select("userId"), {
        indexes: [{ name: "authors_user", columns: ["userId"] }],
      }),
      raw: materialized(fromSql<{ userId: number }>(sql`SELECT "userId" FROM posts`), {
        indexes: [{ name: "raw_user", columns: ["userId"] }],
      }),
    }))
    const scoped = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [multiTenant({ tables: ["posts"], column: "userId", tenantId: 7 })],
    })
    expect(() => scoped.selectFrom("authors").selectAll().toSQL()).toThrow(RowScopeError)
    expect(() => scoped.selectFrom("raw").selectAll().toSQL()).toThrow(RowScopeError)
  })
})
