import { createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import type { InsertNode } from "../../src/ast/nodes.ts"
import {
  caslAuthz,
  defineSchema,
  InvalidArgumentError,
  InvalidExpressionError,
  multiTenant,
  placeholder,
  softDelete,
  sql,
  sumak,
  UnknownColumnError,
  UnsupportedDialectFeatureError,
} from "../../src/index.ts"
import { mssqlDialect } from "../../src/mssql.ts"
import { mysqlDialect } from "../../src/mysql.ts"
import { dialects, makeDb, tables } from "./fixture.ts"
import { namedDb } from "./names-fixture.ts"

const db = makeDb(dialects.pg)
const row = { name: "Ada", email: "a@b.c", age: 1, active: true, tenantId: 1 }

// oxlint-disable-next-line typescript/no-explicit-any
type Loose = any

const tail = (text: string) => text.slice(text.indexOf("ON CONFLICT"))

describe("the predicate of a conflict target", () => {
  it("is printed after the columns on PostgreSQL and SQLite", () => {
    const pg = db
      .insertInto("users")
      .values(row)
      .onConflict(["email"], { where: ({ users }) => users.deletedAt.isNull() })
      .doNothing()
      .toSQL()
    expect(tail(pg.sql)).toBe('ON CONFLICT ("email") WHERE ("deletedAt" IS NULL) DO NOTHING')
    const lite = makeDb(dialects.sqlite) as unknown as typeof db
    const q = lite
      .insertInto("users")
      .values(row)
      .onConflict(["email"], { where: ({ users }) => users.deletedAt.isNull() })
      .doUpdate({ name: "Bob" }, ({ users }) => users.age.gt(3))
      .toSQL()
    expect(tail(q.sql)).toBe(
      'ON CONFLICT ("email") WHERE ("deletedAt" IS NULL) DO UPDATE SET "name" = ? WHERE ("users"."age" > ?)',
    )
    expect(q.params.slice(-2)).toEqual(["Bob", 3])
  })

  it("prints constants of sql.lit() in the text", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Ada", email: "a", age: 1, active: true, tenantId: 1 })
      .onConflict(["email"], {
        where: ({ users }) => users.name.eq(sql.lit("on")).and(users.active.eq(sql.lit(true))),
      })
      .doUpdate(({ excluded }) => ({ name: excluded.name }))
      .toSQL()
    expect(tail(q.sql)).toBe(
      `ON CONFLICT ("email") WHERE (("name" = 'on') AND ("active" = TRUE)) DO UPDATE SET "name" = "excluded"."name"`,
    )
    expect(q.params).toHaveLength(5)
  })

  it("refuses a parameter", () => {
    const on = (where: Loose) => () =>
      db.insertInto("users").values(row).onConflict(["email"], { where })
    for (const where of [
      ({ users }: Loose) => users.name.eq("on"),
      ({ users }: Loose) => users.name.eq(placeholder("n")),
      () => sql<boolean>`name = ${"on"}`,
    ]) {
      expect(on(where)).toThrow(InvalidExpressionError)
      expect(on(where)).toThrow("sql.lit()")
    }
  })

  it("refuses a parameter in a node built by hand", () => {
    const node = db
      .insertInto("users")
      .values(row)
      .onConflict(["email"], { where: ({ users }) => users.deletedAt.isNull() })
      .doNothing()
      .build()
    const bad: InsertNode = {
      ...node,
      onConflict: { ...node.onConflict!, targetWhere: { type: "param", index: 0, value: 1 } },
    }
    expect(() => db.compile(bad)).toThrow(InvalidExpressionError)
  })

  it("needs columns, and checks them and the ones the predicate reads", () => {
    const insert = db.insertInto("users").values(row) as Loose
    expect(() =>
      insert.onConflict({ constraint: "users_email_key" }, { where: () => sql`true` }),
    ).toThrow(InvalidArgumentError)
    expect(() => insert.onConflict(undefined, { where: () => sql`true` })).toThrow(
      InvalidArgumentError,
    )
    expect(() =>
      insert.onConflict(["email"], { where: ({ users }: Loose) => users.deletedAtt.isNull() }),
    ).toThrow(UnknownColumnError)
  })

  it("is refused on MySQL and SQL Server, in types and at run time", () => {
    const my = makeDb(dialects.mysql)
    const ms = makeDb(dialects.mssql)
    expect(() =>
      (makeRaw(my).insertInto("users").values(row) as Loose).onConflict(["email"], {
        where: ({ users }: Loose) => users.deletedAt.isNull(),
      }),
    ).toThrow(UnsupportedDialectFeatureError)
    expect(() =>
      (makeRaw(ms).insertInto("users").values(row) as Loose).onConflict(["email"], {
        where: ({ users }: Loose) => users.deletedAt.isNull(),
      }),
    ).toThrow(UnsupportedDialectFeatureError)
    const node = db
      .insertInto("users")
      .values(row)
      .onConflict(["email"], { where: ({ users }) => users.deletedAt.isNull() })
      .doNothing()
      .build()
    const keyed = { ...node, onConflict: { ...node.onConflict!, keys: [] } }
    expect(() => makeRaw(ms).compile(keyed)).toThrow("onConflict(columns, { where })")
    const schema = defineSchema({ tables })
    const typedMy = sumak({ dialect: mysqlDialect(), schema })
    const typedMs = sumak({ dialect: mssqlDialect(), schema })
    void (() => {
      const on = { where: () => sql<boolean>`true` }
      // @ts-expect-error a target predicate is not available on mysql
      typedMy.insertInto("users").values(row).onConflict(["email"], on)
      // @ts-expect-error a target predicate is not available on mssql
      typedMs.insertInto("users").values(row).onConflict(["email"], on)
    })
  })

  it("uses the database names of its columns", () => {
    const q = namedDb("pg")
      .insertInto("users")
      .values({ userName: "ada" })
      .onConflict(["userName"], { where: ({ users }) => users.createdAt.isNull() })
      .doNothing()
      .toSQL()
    expect(tail(q.sql)).toBe('ON CONFLICT ("user_name") WHERE ("created_at" IS NULL) DO NOTHING')
  })
})

function makeRaw(d: unknown): Loose {
  return d
}

describe("plugins and the conflict target", () => {
  const upsert = (d: typeof db) =>
    tail(
      d
        .insertInto("users")
        .values({ name: "Ada", email: "a", age: 1, active: true } as Loose)
        .onConflict(["email"], { where: ({ users }) => users.deletedAt.isNull() })
        .doUpdate({ name: "Bob" })
        .toSQL().sql,
    )

  it("softDelete adds nothing inside the target", () => {
    expect(
      upsert(makeDb(dialects.pg, [softDelete({ tables: ["users"], column: "deletedAt" })])),
    ).toBe('ON CONFLICT ("email") WHERE ("deletedAt" IS NULL) DO UPDATE SET "name" = $5')
  })

  it("multiTenant filters DO UPDATE and not the target", () => {
    expect(
      upsert(
        makeDb(dialects.pg, [multiTenant({ tables: ["users"], column: "tenantId", tenantId: 7 })]),
      ),
    ).toBe(
      'ON CONFLICT ("email") WHERE ("deletedAt" IS NULL) DO UPDATE SET "name" = $6 WHERE ("users"."tenantId" = $7)',
    )
  })

  it("caslAuthz filters DO UPDATE and not the target", () => {
    const ability = createMongoAbility([
      { action: "create", subject: "User" },
      { action: "read", subject: "User" },
      { action: "update", subject: "User", conditions: { tenantId: 7 } },
    ]) as Loose
    expect(upsert(makeDb(dialects.pg, [caslAuthz({ ability, subjects: { users: "User" } })]))).toBe(
      'ON CONFLICT ("email") WHERE ("deletedAt" IS NULL) DO UPDATE SET "name" = $5 WHERE ("users"."tenantId" = $6)',
    )
  })
})
