import { describe, expect, it } from "vitest"

import {
  boolean,
  defineSchema,
  integer,
  serial,
  softDelete,
  sql,
  sumak,
  text,
  timestamp,
  UnknownColumnError,
} from "../../src/index.ts"
import { mssqlDialect } from "../../src/mssql.ts"
import { mysqlDialect } from "../../src/mysql.ts"
import { pgDialect } from "../../src/pg.ts"

const tables = {
  users: {
    id: serial().primaryKey(),
    name: text().notNull(),
    age: integer(),
    active: boolean(),
    deletedAt: timestamp(),
  },
  posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
}

const schema = defineSchema({ tables }).views(({ db: v, fromSql }) => ({
  adults: v
    .selectFrom("users")
    .select("id", "name")
    .where(({ users }) => users.age.gte(18)),
  everyone: v.selectFrom("users").selectAll(),
  handmade: fromSql<{ id: number }>(sql`SELECT id, 1 AS extra FROM users`),
}))

const db = sumak({
  dialect: pgDialect({ version: 17 }),
  schema,
  plugins: [softDelete({ tables: ["users"], column: "deletedAt" })],
})
const my = sumak({ dialect: mysqlDialect(), schema })
const ms = sumak({ dialect: mssqlDialect(), schema })

// oxlint-disable-next-line typescript/no-explicit-any
type Loose = any

const AGE = '"agee" is not a column of "users". Did you mean "age"?'

function unknown(run: () => unknown, message: string): void {
  expect(run).toThrow(UnknownColumnError)
  expect(run).toThrow(new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`))
}

describe("an unknown column of a callback", () => {
  it("names the close column in a select", () => {
    unknown(() => db.selectFrom("users").where(({ users }) => (users as Loose).agee.eq(1)), AGE)
  })

  it("has no suggestion when nothing is close", () => {
    unknown(
      () => db.selectFrom("users").where(({ users }) => (users as Loose).birthday.eq(1)),
      '"birthday" is not a column of "users"',
    )
  })

  it("does not take a name from Object.prototype for a column", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(() => db.selectFrom("users").where(({ users }) => (users as Loose)[name])).toThrow(
        UnknownColumnError,
      )
    }
  })

  it("is checked in every clause of a select", () => {
    const q = db.selectFrom("users").select("id")
    unknown(() => q.select(({ users }) => ({ a: (users as Loose).agee })), AGE)
    unknown(() => q.groupBy(({ users }) => (users as Loose).agee), AGE)
    unknown(() => q.having(({ users }) => (users as Loose).agee.eq(1)), AGE)
    unknown(() => q.orderBy(({ users }) => (users as Loose).agee), AGE)
    unknown(() => q.distinctOn(({ users }) => (users as Loose).agee), AGE)
    unknown(
      () => q.innerJoin("posts", ({ users, posts }) => posts.userId.eq((users as Loose).agee)),
      AGE,
    )
    unknown(() => q.window("w", ({ users }) => ({ partitionBy: [(users as Loose).agee] })), AGE)
  })

  it("is named by the alias of the table", () => {
    unknown(
      () => db.selectFrom("users", "u").where(({ u }) => (u as Loose).agee.eq(1)),
      '"agee" is not a column of "u". Did you mean "age"?',
    )
  })

  it("is checked in every write", () => {
    unknown(() => db.update("users").set(({ users }) => ({ age: (users as Loose).agee })), AGE)
    unknown(() => db.update("users").where(({ users }) => (users as Loose).agee.eq(1)), AGE)
    unknown(() => db.deleteFrom("users").where(({ users }) => (users as Loose).agee.eq(1)), AGE)
    unknown(() => db.softDelete("users").where(({ users }) => (users as Loose).agee.eq(1)), AGE)
    unknown(
      () =>
        db
          .update("posts")
          .from("users", "u")
          .where(({ u }) => (u as Loose).agee.eq(1)),
      '"agee" is not a column of "u". Did you mean "age"?',
    )
    unknown(
      () =>
        db
          .deleteFrom("posts")
          .using("users")
          .where(({ users }) => (users as Loose).agee.eq(1)),
      AGE,
    )
    unknown(
      () =>
        my
          .update("posts")
          .innerJoin("users", ({ users, posts }) => posts.userId.eq((users as Loose).agee)),
      AGE,
    )
    unknown(
      () =>
        ms
          .deleteFrom("posts")
          .innerJoin("users", ({ users, posts }) => posts.userId.eq((users as Loose).agee)),
      AGE,
    )
    const insert = db.insertInto("users").values({ name: "Ada" })
    unknown(
      () =>
        insert.onConflict(["id"]).doUpdate(({ excluded }) => ({ age: (excluded as Loose).agee })),
      '"agee" is not a column of "excluded". Did you mean "age"?',
    )
    unknown(() => insert.returning(({ users }) => ({ a: (users as Loose).agee })), AGE)
    const merge = db.mergeInto("users")
    unknown(
      () => merge.using("posts", "p", ({ users, p }) => p.userId.eq((users as Loose).agee)),
      AGE,
    )
    unknown(
      () =>
        merge
          .using("posts", "p", ({ users, p }) => p.userId.eq(users.id))
          .whenNotMatched(({ p }) => (p as Loose).titel.isNull()),
      '"titel" is not a column of "p". Did you mean "title"?',
    )
  })

  it("answers symbols and the names log tools and await read", () => {
    db.selectFrom("users").where(({ users }) => {
      const row = users as Loose
      expect(row[Symbol.toPrimitive]).toBeUndefined()
      expect(row[Symbol.toStringTag]).toBeUndefined()
      expect(row.then).toBeUndefined()
      expect(row.toJSON).toBeUndefined()
      expect(row.$$typeof).toBeUndefined()
      return users.id.eq(1)
    })
  })

  it("still reads a column called then", () => {
    const odd = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { t: { then: integer() } } }),
    })
    expect(
      odd
        .selectFrom("t")
        .select("then")
        .where(({ t }) => t.then.eq(1))
        .toSQL().sql,
    ).toBe('SELECT "then" FROM "t" WHERE ("then" = $1)')
  })
})

describe("an unknown column given as a string", () => {
  it("throws in select, groupBy, orderBy and distinctOn", () => {
    const q = db.selectFrom("users") as Loose
    unknown(() => q.select("id", "agee"), AGE)
    unknown(() => q.select("id").groupBy("agee"), AGE)
    unknown(() => q.select("id").orderBy("agee"), AGE)
    unknown(() => q.select("id").distinctOn("agee"), AGE)
  })

  it("throws in returning, onConflict and the ordering of a write", () => {
    const row = { name: "Ada" }
    unknown(() => (db.insertInto("users").values(row) as Loose).returning("agee"), AGE)
    unknown(() => (db.insertInto("users").values(row) as Loose).onConflict(["agee"]), AGE)
    unknown(() => (db.update("users") as Loose).returning("agee"), AGE)
    unknown(() => (db.deleteFrom("users") as Loose).returning("agee"), AGE)
    unknown(() => (db.softDelete("users") as Loose).returning("agee"), AGE)
    unknown(() => (my.update("users") as Loose).orderBy("agee"), AGE)
    unknown(() => (my.deleteFrom("users") as Loose).orderBy("agee"), AGE)
  })

  it("names every table a joined query reads", () => {
    const q = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
    unknown(
      () => (q as Loose).select("titel"),
      '"titel" is not a column of "users" or "posts". Did you mean "title"?',
    )
  })

  it("suggests a column for a misspelled insert key", () => {
    unknown(() => (db.insertInto("users") as Loose).values({ name: "Ada", agee: 1 }), AGE)
  })

  it("lets orderBy, groupBy and distinctOn name an output alias", () => {
    const q = db.selectFrom("users").select(({ users }) => ({ years: users.age }))
    expect(q.groupBy("years").orderBy("years").toSQL().sql).toBe(
      'SELECT "age" AS "years" FROM "users" WHERE ("deletedAt" IS NULL) GROUP BY "years" ORDER BY "years" ASC',
    )
    unknown(
      () => (q as Loose).orderBy("yeers"),
      '"yeers" is not a column of "users". Did you mean "years"?',
    )
  })
})

describe("the names of a derived source", () => {
  const latest = db.selectFrom("posts").select("userId", "title").as("latest")

  it("are the outputs of a derived table", () => {
    expect(
      db
        .selectFrom(latest)
        .select("title")
        .where(({ latest: l }) => l.userId.eq(1))
        .toSQL().sql,
    ).toBe(
      'SELECT "title" FROM (SELECT "userId", "title" FROM "posts") AS "latest" WHERE ("userId" = $1)',
    )
    unknown(
      () => db.selectFrom(latest).where(({ latest: l }) => (l as Loose).id.eq(1)),
      '"id" is not a column of "latest"',
    )
  })

  it("follow selectAll() into the source", () => {
    const all = db.selectFrom("users").selectAll().as("all")
    unknown(
      () => db.selectFrom(all).where(({ all: a }) => (a as Loose).agee.eq(1)),
      '"agee" is not a column of "all". Did you mean "age"?',
    )
  })

  it("are the outputs of a CTE", () => {
    const q = db.with("authors", db.selectFrom("posts").select("userId"))
    expect(q.selectFrom("authors").select("userId").toSQL().sql).toBe(
      'WITH "authors" AS (SELECT "userId" FROM "posts") SELECT "userId" FROM "authors"',
    )
    unknown(
      () => q.selectFrom("authors").where(({ authors }) => (authors as Loose).userid.eq(1)),
      '"userid" is not a column of "authors". Did you mean "userId"?',
    )
    unknown(
      () =>
        db
          .update("users")
          .with("authors", db.selectFrom("posts").select("userId"))
          .from("authors")
          .where(({ authors }) => (authors as Loose).title.eq("x")),
      '"title" is not a column of "authors"',
    )
  })

  it("come from the CTE and not from a table of the same name", () => {
    const q = (db as Loose).with("users", db.selectFrom("posts").select("title"))
    expect(q.selectFrom("users").select("title").build().columns).toHaveLength(1)
    unknown(() => q.selectFrom("users").select("name"), '"name" is not a column of "users"')
    const nested = q.withRecursive("walk", db.selectFrom("posts").select("title"), (self: Loose) =>
      self.selectFrom("users").select("title"),
    )
    expect(nested.selectFrom("walk").select("title").build().ctes).toHaveLength(2)
  })

  it("are the seed's outputs inside a recursive step", () => {
    unknown(
      () =>
        db.withRecursive(
          "nums",
          db.selectFrom("users").select(({ users }) => ({ n: users.age })),
          (self) =>
            self
              .selectFrom("nums")
              .select(({ nums }) => ({ n: (nums as Loose).m.add(1) })) as Loose,
        ),
      '"m" is not a column of "nums"',
    )
  })

  it("are the columns of a values() source", () => {
    const v = db.values("v", [{ id: 1, label: "a" }])
    unknown(
      () => db.selectFrom(v).where(({ v: r }) => (r as Loose).labell.eq("a")),
      '"labell" is not a column of "v". Did you mean "label"?',
    )
  })

  it("are the outputs of a view", () => {
    unknown(
      () => db.selectFrom("adults").where(({ adults }) => (adults as Loose).birthday.eq(1)),
      '"birthday" is not a column of "adults"',
    )
    unknown(
      () => db.selectFrom("everyone").where(({ everyone }) => (everyone as Loose).agee.eq(1)),
      '"agee" is not a column of "everyone". Did you mean "age"?',
    )
  })

  it("are checked while a view is defined", () => {
    unknown(
      () =>
        defineSchema({ tables }).views(({ db: v }) => ({
          bad: v.selectFrom("users").where(({ users }) => (users as Loose).agee.eq(1)),
        })),
      AGE,
    )
  })
})

describe("a source with unknown names is not checked", () => {
  it("a view written as raw SQL, and a query over it", () => {
    expect(
      (db.selectFrom("handmade").select("id") as Loose)
        .where(({ handmade }: Loose) => handmade.extra.eq(1))
        .toSQL().sql,
    ).toBe('SELECT "id" FROM "handmade" WHERE ("extra" = $1)')
    const all = db.selectFrom("handmade").selectAll().as("h")
    expect(() => (db.selectFrom(all) as Loose).select("extra")).not.toThrow()
  })

  it("a graph table", () => {
    const g = db.graphTable("social").match`(p:Person)`.columns({ who: "p.name" }).as("g")
    expect(() => (db.selectFrom(g) as Loose).select("anything")).not.toThrow()
  })

  it("a raw select-list item", () => {
    const q = db.selectFrom("users").select("id")
    const node = { ...q.build(), columns: [{ type: "raw", sql: "1 AS x", params: [] }] }
    const derived = { ...q, build: () => node } as Loose
    expect(() => (db.with("odd", derived) as Loose).selectFrom("odd").select("x")).not.toThrow()
  })

  it("raw sql", () => {
    expect(
      db
        .selectFrom("users", "u")
        .select("id")
        .where(() => sql<boolean>`agee > 1`)
        .orderBy(() => sql`agee`)
        .build(),
    ).toBeDefined()
  })
})
