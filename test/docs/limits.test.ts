import { existsSync, readFileSync } from "node:fs"
import { posix } from "node:path"

import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import Database from "better-sqlite3"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { DbError } from "../../src/errors.ts"
import { caslAuthz, multiTenant, softDelete } from "../../src/plugin/factories.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { hasTest } from "./pages.ts"

const PAGE = "docs/what-sumak-does-not-do.md"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      age: integer(),
      tenant_id: integer(),
      deleted_at: timestamp(),
    },
    posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
    ghosts: { id: serial().primaryKey() },
  },
  relations: (r) => ({ users: { posts: r.many("posts", { from: "id", to: "userId" }) } }),
})

describe("what sumak does not do", () => {
  let sent: string[]
  let file: InstanceType<typeof Database>
  const open = () =>
    sumak({
      dialect: sqliteDialect(),
      schema,
      driver: betterSqlite3Driver(file as unknown as BetterSqlite3Database),
      onQuery: (event) => {
        if (event.phase === "start") sent.push(event.sql)
      },
    })

  beforeEach(() => {
    sent = []
    file = new Database(":memory:")
    file.exec(
      "CREATE TABLE users (id integer primary key, name text, age integer, tenant_id integer, deleted_at text)",
    )
    file.exec("INSERT INTO users (id, name, age) VALUES (1, 'Ada', 36), (2, 'Bob', 'old')")
  })

  it("a row is a plain object that is read again by every call", async () => {
    const ada = open()
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.id.eq(1))
    const row = await ada.one()
    row.name = "Eve"
    expect(await ada.one()).toEqual({ id: 1, name: "Ada" })
    expect(sent).toHaveLength(2)
  })

  it("an insert writes one table", () => {
    const nested = { name: "Cy", posts: [{ title: "Hello" }] }
    expect(() =>
      open()
        .insertInto("users")
        .values(nested as never),
    ).toThrow('"posts" is not a column of "users"')
  })

  it("a failed statement is not sent again", async () => {
    const error = await open()
      .selectFrom("ghosts")
      .select("id")
      .many()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DbError)
    expect(sent).toHaveLength(1)
  })

  it("a row that does not fit the schema is returned as it is", async () => {
    const bob = await open()
      .selectFrom("users")
      .select("age")
      .where(({ users }) => users.id.eq(2))
      .one()
    expect(bob).toEqual({ age: "old" })
  })

  const { can, build } = new AbilityBuilder(createMongoAbility)
  can("read", "users", { tenant_id: 7 })
  const plugins = {
    multiTenant: multiTenant({ tables: ["users"], tenantId: 7 }),
    caslAuthz: caslAuthz({ ability: build(), subjects: { users: "users" } }),
    softDelete: softDelete({ tables: ["users"] }),
  }

  describe.each(Object.entries(plugins))("%s", (_, plugin) => {
    const db = sumak({ dialect: pgDialect(), schema, plugins: [plugin] })

    it("raw SQL is sent without the filter of a plugin", () => {
      expect(db.selectFrom("users").select("id").toSQL().sql).toContain(" WHERE ")
      expect(db.raw`SELECT id FROM users`.toSQL()).toMatchObject({
        sql: "SELECT id FROM users",
        params: [],
      })
    })

    it("a graph table has no filter of a plugin", () => {
      const people = db.graphTable("social").match`(p:users)`
        .columns({ name: "p.name" })
        .as("people")
      const { sql, params } = db.selectFrom(people).select("name").toSQL()
      expect(sql).toContain("GRAPH_TABLE")
      expect(sql).not.toContain("WHERE")
      expect(params).toEqual([])
    })
  })

  it("a hook is not called for a subquery", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    let calls = 0
    db.hook("select:before", () => {
      calls++
    })
    db.selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.in(db.selectFrom("posts").select("userId")))
      .toSQL()
    expect(calls).toBe(1)
  })
})

describe(PAGE, () => {
  const items = readFileSync(PAGE, "utf8")
    .split("\n")
    .filter((line) => /^\s*(?:[-*+]|\d+\.) /.test(line))

  it("has a list", () => {
    expect(items.length).toBeGreaterThan(10)
  })

  it.each(items)("%s", (item) => {
    const links = [...item.matchAll(/\[([^\]]+)\]\((\.\.\/(?:test|bench)\/[^)]+)\)/g)]
    expect(links.length, "a link to a file under test/ or bench/").toBeGreaterThan(0)
    for (const [, title, target] of links) {
      const path = posix.join("docs", target!)
      expect(existsSync(path), path).toBe(true)
      if (path.endsWith(".test.ts")) expect(hasTest(path, title!), `${path}: ${title}`).toBe(true)
    }
  })
})
