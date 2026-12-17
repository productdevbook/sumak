import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { RowScopeError, SumakError } from "../../src/errors.ts"
import { caslAuthz, multiTenant } from "../../src/plugin/factories.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    posts: { id: serial().primaryKey(), title: text().notNull(), tenant_id: integer().notNull() },
    comments: {
      id: serial().primaryKey(),
      post_id: integer().notNull(),
      tenant_id: integer().notNull(),
    },
    labels: { id: serial().primaryKey(), name: text().notNull() },
  },
})
  .views(({ db, fromSql }) => ({
    postTitles: db.selectFrom("posts").select("id", "title", "tenant_id"),
    labelNames: db.selectFrom("labels").select("name"),
    rawPosts: fromSql<{ id: number; tenant_id: number }>(sql`SELECT id, tenant_id FROM posts`),
  }))
  .views(({ db }) => ({
    titlesOfTitles: db.selectFrom("postTitles").select("id", "title", "tenant_id"),
  }))

const tenant = (config: { tables?: string[]; unscopedViews?: string[] } = {}) =>
  sumak({
    dialect: pgDialect(),
    schema,
    plugins: [multiTenant({ tables: ["posts", "comments"], tenantId: 7, ...config })],
  })

const refused = (table: string) => expect.objectContaining({ name: "RowScopeError", table })

describe("multiTenant and views over a scoped table", () => {
  const db = tenant()

  it("refuses FROM a view over a scoped table", () => {
    expect(() => db.selectFrom("postTitles").selectAll().toSQL()).toThrow(RowScopeError)
    expect(() => db.selectFrom("postTitles").selectAll().toSQL()).toThrow(/postTitles/)
  })

  it("refuses a view over a view over a scoped table", () => {
    expect(() => db.selectFrom("titlesOfTitles").selectAll().toSQL()).toThrow(
      refused("titlesOfTitles"),
    )
  })

  it("refuses a view written with fromSql, which cannot be analysed", () => {
    expect(() => db.selectFrom("rawPosts").selectAll().toSQL()).toThrow(refused("rawPosts"))
  })

  it("lets a view over unscoped tables through", () => {
    expect(db.selectFrom("labelNames").selectAll().toSQL().sql).toBe('SELECT * FROM "labelNames"')
  })

  it("refuses a join", () => {
    expect(() =>
      db
        .selectFrom("labels")
        .innerJoin("postTitles", ({ labels, postTitles }) => postTitles.id.eq(labels.id))
        .select("title")
        .toSQL(),
    ).toThrow(refused("postTitles"))
  })

  it("refuses a subquery", () => {
    expect(() =>
      db
        .selectFrom("labels")
        .where(({ labels }) => labels.id.in(db.selectFrom("postTitles").select("id")))
        .selectAll()
        .toSQL(),
    ).toThrow(refused("postTitles"))
  })

  it("refuses a CTE body", () => {
    expect(() =>
      db
        .selectFrom("labels")
        .with("p", db.selectFrom("postTitles").select("id"))
        .selectAll()
        .toSQL(),
    ).toThrow(refused("postTitles"))
  })

  it("refuses INSERT ... SELECT from the view", () => {
    expect(() =>
      db
        .insertInto("labels")
        .fromSelect(["name"], db.selectFrom("postTitles").select({ name: sql<string>`title` }))
        .toSQL(),
    ).toThrow(refused("postTitles"))
  })

  it("refuses a MERGE source built from the view", () => {
    expect(() =>
      db
        .mergeInto("labels")
        .using(db.selectFrom("postTitles").select("id").as("s"), ({ labels, s }) =>
          s.id.eq(labels.id),
        )
        .whenMatched()
        .delete()
        .toSQL(),
    ).toThrow(refused("postTitles"))
  })

  it("accepts the views named in unscopedViews and leaves them unfiltered", () => {
    const ok = tenant({ unscopedViews: ["postTitles", "titlesOfTitles", "rawPosts"] })
    expect(ok.selectFrom("postTitles").selectAll().toSQL().sql).toBe('SELECT * FROM "postTitles"')
    expect(ok.selectFrom("titlesOfTitles").selectAll().toSQL().sql).toBe(
      'SELECT * FROM "titlesOfTitles"',
    )
    expect(ok.selectFrom("rawPosts").selectAll().toSQL().sql).toBe('SELECT * FROM "rawPosts"')
  })

  it("filters a view listed in tables like a table", () => {
    const listed = tenant({ tables: ["posts", "comments", "postTitles"] })
    expect(listed.selectFrom("postTitles").selectAll().toSQL()).toEqual({
      sql: 'SELECT * FROM "postTitles" WHERE ("tenant_id" = $1)',
      params: [7],
    })
    expect(() => listed.selectFrom("titlesOfTitles").selectAll().toSQL()).toThrow(
      refused("titlesOfTitles"),
    )
  })

  it("validates unscopedViews against the views of the schema", () => {
    expect(() => tenant({ unscopedViews: ["posts"] })).toThrow(SumakError)
    expect(() => tenant({ unscopedViews: ["nope"] })).toThrow(/names the view "nope"/)
  })

  it("applies to plugins added with use()", () => {
    const plain = sumak({ dialect: pgDialect(), schema })
    expect(plain.selectFrom("postTitles").selectAll().toSQL().sql).toBe(
      'SELECT * FROM "postTitles"',
    )
    const scoped = plain.use(multiTenant({ tables: ["posts"], tenantId: 1 }))
    expect(() => scoped.selectFrom("postTitles").selectAll().toSQL()).toThrow(RowScopeError)
  })
})

describe("caslAuthz and views over a scoped table", () => {
  const { can, build } = new AbilityBuilder(createMongoAbility)
  can("read", "Post", { tenant_id: 7 })
  const ability = build()
  const withCasl = (unscopedViews?: string[]) =>
    sumak({
      dialect: pgDialect(),
      schema,
      plugins: [caslAuthz({ ability, subjects: { posts: "Post" }, unscopedViews })],
    })

  it("refuses a view over a table in subjects", () => {
    expect(() => withCasl().selectFrom("postTitles").selectAll().toSQL()).toThrow(
      refused("postTitles"),
    )
    expect(() => withCasl().selectFrom("titlesOfTitles").selectAll().toSQL()).toThrow(RowScopeError)
    expect(() => withCasl().selectFrom("rawPosts").selectAll().toSQL()).toThrow(RowScopeError)
  })

  it("accepts a view named in unscopedViews", () => {
    expect(withCasl(["postTitles"]).selectFrom("postTitles").selectAll().toSQL().sql).toBe(
      'SELECT * FROM "postTitles"',
    )
  })

  it("validates unscopedViews", () => {
    expect(() => withCasl(["posts"])).toThrow(SumakError)
  })
})
