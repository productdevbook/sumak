import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { RowScopeError } from "../../src/errors.ts"
import {
  caslAuthz,
  dataMasking,
  multiTenant,
  softDelete,
  withSchema,
} from "../../src/plugin/factories.ts"
import { not, scalar } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), email: text() },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      tenantId: integer(),
      deletedAt: timestamp(),
    },
  },
}).views(({ db }) => ({ postIds: db.selectFrom("posts").select("id") }))

const make = (...plugins: any[]) => sumak({ dialect: pgDialect(), schema, plugins })
type Db = ReturnType<typeof make>

const { can, build } = new AbilityBuilder(createMongoAbility)
can("read", "posts", { tenantId: 7 })
can("read", "users")
const ability = build()

const positions: Record<string, (db: Db) => string> = {
  "a select list": (db) =>
    db
      .selectFrom("users")
      .select(() => ({ x: sql`f(${scalar(db.selectFrom("posts").select("id"))})` }))
      .toSQL().sql,
  "a predicate": (db) =>
    db
      .selectFrom("users")
      .select("id")
      .where(() => sql<boolean>`${scalar(db.selectFrom("posts").select("id"))} > 1`)
      .toSQL().sql,
  "a nested template": (db) =>
    db
      .selectFrom("users")
      .select(() => ({
        x: sql`f(${sql.join([sql`g(${scalar(db.selectFrom("posts").select("id"))})`])})`,
      }))
      .toSQL().sql,
  "a list": (db) =>
    db
      .selectFrom("users")
      .select(() => ({ x: sql`${sql.list([scalar(db.selectFrom("posts").select("id"))])}` }))
      .toSQL().sql,
  "db.raw": (db) => db.raw`SELECT ${scalar(db.selectFrom("posts").select("id"))}`.toSQL().sql,
  "db.select": (db) =>
    db.select(() => ({ x: scalar(db.selectFrom("posts").select("id")) })).toSQL().sql,
  "an UPDATE": (db) =>
    db
      .update("users")
      .set({ email: sql<string>`f(${scalar(db.selectFrom("posts").select("id"))})` })
      .where(({ users }) => users.id.eq(1))
      .toSQL().sql,
}

describe("a subquery embedded in a template goes through the plugins", () => {
  for (const [position, compile] of Object.entries(positions)) {
    it(`in ${position}`, () => {
      const posts = 'FROM "posts" WHERE'
      expect(
        compile(make(multiTenant({ tables: ["posts"], tenantId: 7, column: "tenantId" }))),
      ).toContain(`${posts} ("tenantId" = `)
      expect(compile(make(softDelete({ tables: ["posts"], column: "deletedAt" })))).toContain(
        `${posts} ("deletedAt" IS NULL)`,
      )
      expect(compile(make(withSchema("app")))).toContain('FROM "app"."posts"')
    })
  }

  it("under a CASL ability", () => {
    const db = make(caslAuthz({ ability, subjects: { posts: "posts" } }))
    expect(positions["a select list"]!(db)).toContain('FROM "posts" WHERE ("tenantId" = ')
    expect(positions["db.select"]!(db)).toContain('FROM "posts" WHERE ("tenantId" = ')
  })

  it("refuses a view over a scoped table", () => {
    const db = make(multiTenant({ tables: ["posts"], tenantId: 7, column: "tenantId" }))
    const q = db.raw`SELECT ${scalar(db.selectFrom("postIds").select("id"))}`
    expect(() => q.toSQL()).toThrow(RowScopeError)
  })
})

describe("an embedded expression and the checks that read the statement", () => {
  it("does not let an always-true embedded condition count as a WHERE", () => {
    const db = make()
    const q = db.deleteFrom("posts").where(() => sql<boolean>`${not(sql.lit(false))}`)
    expect(() => q.toSQL()).toThrow(/WHERE|allRows/)
  })

  it("does not reach a masked column unseen", () => {
    const db = make(
      dataMasking({ rules: [{ table: "users", column: "email", mask: "email" }] } as never),
    )
    const direct = db.selectFrom("users").select(({ users }) => ({ x: sql`lower(${users.email})` }))
    const embedded = db
      .selectFrom("users")
      .select(({ users }) => ({ x: sql`lower(${not(users.email.eq("a"))})` }))
    const outcome = (q: { toSQL(): unknown }) => {
      try {
        q.toSQL()
        return "compiled"
      } catch (error) {
        return (error as Error).name
      }
    }
    expect(outcome(embedded)).toBe(outcome(direct))
  })
})
