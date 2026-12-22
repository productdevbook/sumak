import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { CrossTenantJoinError, RowScopeError } from "../../src/errors.ts"
import { caslAuthz } from "../../src/plugin/casl.ts"
import { multiTenant, softDelete } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { fts5, sqliteDialect, textSearch } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

// An FTS5 table with content returns the text of the table it indexes.

const schema = defineSchema({
  tables: {
    posts: {
      id: integer().primaryKey().name("post_id"),
      tenant_id: integer().notNull(),
      body: text().notNull(),
      deleted_at: timestamp(),
    },
    search: fts5("search", { body: text().notNull() }, { content: "posts" }),
    notes: fts5("notes", { body: text() }),
  },
})
const dbOf = (...plugins: SumakPlugin[]) => sumak({ dialect: sqliteDialect(), schema, plugins })

const tenant = (strict = false) => multiTenant({ tables: ["posts"], tenantId: () => 7, strict })
const OWN = 'SELECT "posts"."post_id" AS "id" FROM "posts" WHERE ("posts"."tenant_id" = ?)'

describe("multiTenant over an FTS5 table", () => {
  it("filters a search by the rows of the indexed table", () => {
    const { sql, params } = dbOf(tenant())
      .selectFrom("search")
      .select("body")
      .where(({ search }) => textSearch([search.body], "x"))
      .toSQL()
    expect(sql).toBe(
      `SELECT "body" FROM "search" WHERE (("body" MATCH ('"' || replace(replace(?, '"', '""'), ' ', '" "') || '"')) AND ("rowid" IN (${OWN})))`,
    )
    expect(params).toEqual(["x", 7])
  })

  it("filters it in a join, a left join and a cross join", () => {
    const db = dbOf(tenant())
    const joined = db
      .selectFrom("notes")
      .leftJoin("search", ({ notes, search }) => notes.rowid.eq(search.rowid))
      .select(({ search }) => ({ body: search.body }))
      .toSQL().sql
    expect(joined).toContain(`"search"."rowid" IN (${OWN})`)
    const crossed = db
      .selectFrom("notes")
      .crossJoin("search")
      .select(({ search }) => ({ body: search.body }))
      .toSQL().sql
    expect(crossed).toContain(`FROM "search" WHERE ("search"."rowid" IN (${OWN}))`)
    expect(crossed).toMatch(/SELECT [^()]*"rowid"[^()]* FROM "search"/)
  })

  it("filters an update and a delete of the index", () => {
    const db = dbOf(tenant())
    expect(
      db
        .update("search")
        .set({ body: "y" })
        .where(({ search }) => search.rowid.eq(1))
        .toSQL().sql,
    ).toContain(`"rowid" IN (${OWN})`)
    expect(
      db
        .deleteFrom("search")
        .where(({ search }) => search.rowid.eq(1))
        .toSQL().sql,
    ).toContain(`"rowid" IN (${OWN})`)
  })

  it("leaves one that holds its own text alone", () => {
    expect(dbOf(tenant()).selectFrom("notes").select("body").toSQL().sql).toBe(
      'SELECT "body" FROM "notes"',
    )
  })

  it("counts it as a table of the tenant in strict mode", () => {
    const db = dbOf(tenant(true))
    const withPosts = db
      .selectFrom("search")
      .innerJoin("posts", ({ posts, search }) => posts.id.eq(search.rowid))
      .select(({ posts }) => ({ id: posts.id }))
    expect(withPosts.toSQL().params).toEqual([7, 7])
    const withNotes = db
      .selectFrom("search")
      .innerJoin("notes", ({ notes, search }) => notes.rowid.eq(search.rowid))
      .select(({ notes }) => ({ body: notes.body }))
    expect(() => withNotes.toSQL()).toThrow(CrossTenantJoinError)
  })

  it("needs a tenant for it, and reports it as scoped", () => {
    const db = dbOf(multiTenant({ tables: ["posts"], tenantId: () => undefined }))
    expect(() => db.selectFrom("search").select("body").toSQL()).toThrow(RowScopeError)
    expect(db.rowScopes()).toEqual([{ plugin: "multiTenant", tables: ["posts", "search"] }])
  })
})

it("softDelete hides the text of deleted rows, and shows it on request", () => {
  const db = dbOf(softDelete({ tables: ["posts"] }))
  const query = db.selectFrom("search").select("body")
  const rows = (condition: string): string =>
    `SELECT "body" FROM "search" WHERE ("rowid" IN (SELECT "posts"."post_id" AS "id" FROM "posts" WHERE ("posts"."deleted_at" ${condition})))`
  expect(query.toSQL().sql).toBe(rows("IS NULL"))
  expect(query.onlyDeleted().toSQL().sql).toBe(rows("IS NOT NULL"))
  expect(query.includeDeleted().toSQL().sql).toBe('SELECT "body" FROM "search"')
  expect(db.deleteFrom("search").allRows().toSQL().sql).toBe('DELETE FROM "search"')
})

describe("caslAuthz over an FTS5 table", () => {
  const abilityOf = (define: (b: AbilityBuilder<any>) => void) => {
    const builder = new AbilityBuilder(createMongoAbility)
    define(builder)
    return builder.build()
  }

  it("applies the rules of the indexed table", () => {
    const ability = abilityOf((b) => b.can("read", "Post", { tenant_id: 3 }))
    const db = dbOf(caslAuthz({ ability, subjects: { posts: "Post" } }))
    const { sql, params } = db.selectFrom("search").select("body").toSQL()
    expect(sql).toBe(`SELECT "body" FROM "search" WHERE ("rowid" IN (${OWN}))`)
    expect(params).toEqual([3])
  })

  it("forbids it when the table is forbidden", () => {
    const db = dbOf(caslAuthz({ ability: abilityOf(() => {}), subjects: { posts: "Post" } }))
    expect(() => db.selectFrom("search").select("body").toSQL()).toThrow("Post")
  })
})
