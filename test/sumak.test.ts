import { describe, expect, expectTypeOf, it } from "vitest"

import { compileDDL, ddl, generateDDL } from "../src/ddl.ts"
import { mssqlDialect } from "../src/dialect/mssql.ts"
import { mysqlDialect } from "../src/dialect/mysql.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { MissingDriverError } from "../src/driver/execute.ts"
import type { Driver } from "../src/driver/types.ts"
import { InvalidConfigError, SumakError } from "../src/errors.ts"
import { tx } from "../src/ns/tx.ts"
import { audit, multiTenant, softDelete, withSchema } from "../src/plugin/factories.ts"
import { boolean, integer, serial, text, timestamp } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { Sumak, sumak } from "../src/sumak.ts"
import type { Transaction } from "../src/sumak.ts"
import { mockDriver } from "./helpers/driver.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().notNull(),
      active: boolean().defaultTo(true),
      createdAt: timestamp().defaultTo("now()"),
      updatedAt: timestamp(),
    },
    posts: {
      id: serial().primaryKey(),
      title: text().notNull(),
      body: text(),
      userId: integer().references("users", "id"),
    },
  },
}).views(({ db }) => ({
  userNames: db.selectFrom("users").select("name"),
}))

const db = sumak({ dialect: pgDialect(), schema })

function recordingDriver(): { driver: Driver; log: string[] } {
  const log: string[] = []
  const driver: Driver = mockDriver("pg", {
    connection: "single",
    async query(sql, params) {
      log.push(`query ${sql} ${JSON.stringify(params)}`)
      return [{ id: 1, name: "a" }]
    },
    async execute(sql, params) {
      log.push(`execute ${sql} ${JSON.stringify(params)}`)
      return { affected: 1 }
    },
  })
  return { driver, log }
}

describe("sumak()", () => {
  it("selectFrom infers table names", () => {
    expect(db.selectFrom("users").toSQL().sql).toBe('SELECT * FROM "users"')
  })

  it("select narrows columns", () => {
    expect(db.selectFrom("users").select("id", "name").toSQL().sql).toBe(
      'SELECT "id", "name" FROM "users"',
    )
  })

  it("where takes a callback that receives the tables by name", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.id.eq(42))
      .toSQL()
    expect(q).toEqual({ sql: 'SELECT "id", "name" FROM "users" WHERE ("id" = $1)', params: [42] })
  })

  it("insertInto binds the values", () => {
    const q = db.insertInto("users").values({ name: "Alice", email: "a@x.com" }).toSQL()
    expect(q).toEqual({
      sql: 'INSERT INTO "users" ("name", "email") VALUES ($1, $2)',
      params: ["Alice", "a@x.com"],
    })
  })

  it("update and deleteFrom", () => {
    expect(
      db
        .update("users")
        .set({ name: "Bob" })
        .where(({ users }) => users.id.eq(1))
        .toSQL(),
    ).toEqual({ sql: 'UPDATE "users" SET "name" = $1 WHERE ("id" = $2)', params: ["Bob", 1] })
    expect(
      db
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .toSQL(),
    ).toEqual({ sql: 'DELETE FROM "users" WHERE ("id" = $1)', params: [1] })
  })

  it("views are read like tables and never written", () => {
    expect(db.selectFrom("userNames").selectAll().toSQL().sql).toBe('SELECT * FROM "userNames"')
    // @ts-expect-error a view is not a writable table
    expect(() => db.insertInto("userNames")).not.toThrow()
  })

  it("exposes the schema it was built from and the dialect name", () => {
    expect(db.definition).toBe(schema)
    expect(db.dialectName()).toBe("pg")
    expectTypeOf(db).toEqualTypeOf<Sumak<typeof schema, "pg">>()
  })

  it("generateDDL creates the tables", () => {
    expect(generateDDL(db).map((q) => q.sql)).toEqual([
      'CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "name" text NOT NULL, "email" text NOT NULL, "active" boolean DEFAULT TRUE, "createdAt" timestamp DEFAULT \'now()\', "updatedAt" timestamp)',
      'CREATE TABLE "posts" ("id" serial PRIMARY KEY NOT NULL, "title" text NOT NULL, "body" text, "userId" integer REFERENCES "users"("id"))',
    ])
  })

  it("ddl(db) builds DDL and compileDDL(db, node) prints it", () => {
    expect(compileDDL(db, ddl(db).dropTable("posts").ifExists().build()).sql).toBe(
      'DROP TABLE IF EXISTS "posts"',
    )
  })

  it("compiles transaction control", () => {
    expect(db.compile(tx.begin({ isolation: "SERIALIZABLE" })).sql).toBe(
      "BEGIN ISOLATION LEVEL SERIALIZABLE",
    )
  })

  it("mergeInto is not available where the dialect has no MERGE", () => {
    const my = sumak({ dialect: mysqlDialect(), schema })
    const ms = sumak({ dialect: mssqlDialect(), schema })
    // @ts-expect-error MERGE is not available on mysql
    my.mergeInto("users")
    expect(ms.mergeInto("users")).toBeDefined()
  })
})

describe("sumak() options", () => {
  const withOption = (key: string, value: unknown) =>
    sumak({ dialect: pgDialect(), schema, [key]: value } as never)

  it("throws InvalidConfigError for an option it does not know, naming the near one", () => {
    const error = (() => {
      try {
        withOption("optimise", true)
      } catch (e) {
        return e
      }
    })()
    expect(error).toBeInstanceOf(InvalidConfigError)
    expect(error).toMatchObject({
      code: "SUMAK_CONFIG_INVALID",
      option: "optimise",
      message: 'unknown option "optimise" (did you mean "optimize"?)',
    })
  })

  it("checks the options before the schema", () => {
    expect(() => sumak({ optimise: true } as never)).toThrow(
      'unknown option "optimise" (did you mean "optimize"?)',
    )
  })

  it("lists the options when nothing is near", () => {
    expect(() => withOption("transactions", true)).toThrow(
      'unknown option "transactions"; the options are dialect, schema, plugins, hooks, driver, onQuery, onQueryError, log, sqlComments, normalize, optimize',
    )
  })

  it("rejects the removed keys of 0.3", () => {
    expect(() => withOption("optimizeQueries", false)).toThrow(/"optimizeQueries": use optimize/)
    expect(() => withOption("rules", [])).toThrow(/"rules": pass optimize/)
    expect(() => withOption("tables", {})).toThrow(/"tables": pass schema: defineSchema/)
  })

  it("does not take a key of Object.prototype for a known option", () => {
    expect(() => withOption("toString", 1)).toThrow(/unknown option "toString"/)
  })

  it("accepts every option it documents", () => {
    expect(() =>
      sumak({
        dialect: pgDialect(),
        schema,
        plugins: [],
        hooks: {},
        onQuery: () => {},
        normalize: { flattenLogical: true },
        optimize: { rules: [] },
      }),
    ).not.toThrow()
  })
})

describe("plugins", () => {
  it("compile runs the plugin pipeline", () => {
    const dbP = sumak({ dialect: pgDialect(), schema, plugins: [withSchema("public")] })
    expect(dbP.compile(dbP.selectFrom("users").build()).sql).toBe('SELECT * FROM "public"."users"')
  })

  it("several plugins compose", () => {
    const dbP = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [
        withSchema("app"),
        softDelete({ tables: ["users"], column: "active", flag: "boolean" }),
      ],
    })
    expect(dbP.compile(dbP.selectFrom("users").build()).sql).toBe(
      'SELECT * FROM "app"."users" WHERE ("active" = FALSE)',
    )
  })

  it("use() returns a new instance and leaves the first alone", () => {
    const audited = db.use(
      audit({ tables: ["users"], createdAt: "createdAt", updatedAt: "updatedAt" }),
    )
    const row = { name: "A", email: "b" }
    expect(audited.insertInto("users").values(row).toSQL().sql).toContain("CURRENT_TIMESTAMP")
    expect(db.insertInto("users").values(row).toSQL().sql).not.toContain("CURRENT_TIMESTAMP")
    expectTypeOf(audited).toEqualTypeOf(db)
  })

  it("use() rejects a plugin that names a table the schema does not have", () => {
    expect(() => db.use(multiTenant({ tables: ["usrs"], tenantId: 1 }))).toThrow(SumakError)
  })

  it("a table the schema does not have is an error at construction", () => {
    expect(() =>
      sumak({
        dialect: pgDialect(),
        schema,
        plugins: [multiTenant({ tables: ["usrs"], tenantId: 1 })],
      }),
    ).toThrow(/names the table "usrs", which is not in the schema/)
  })

  it("a column the schema does not have is an error at construction", () => {
    expect(() =>
      sumak({
        dialect: pgDialect(),
        schema,
        plugins: [softDelete({ tables: ["users"], column: "gone_at" })],
      }),
    ).toThrow(/names the column "users.gone_at"/)
  })

  it("withSchema returns the same typed object, qualifying every table of the statement", () => {
    const scoped = db.withSchema("tenant_42")
    expectTypeOf(scoped).toEqualTypeOf(db)
    expect(
      scoped
        .selectFrom("users")
        .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
        .select("title")
        .toSQL().sql,
    ).toBe(
      'SELECT "title" FROM "tenant_42"."users" INNER JOIN "tenant_42"."posts" ON ("posts"."userId" = "users"."id")',
    )
    expect(db.selectFrom("users").select("id").toSQL().sql).toBe('SELECT "id" FROM "users"')
  })
})

describe("hooks", () => {
  it("hooks given to sumak() and db.hook() both see the compiled query", () => {
    const seen: string[] = []
    const hooked = sumak({
      dialect: pgDialect(),
      schema,
      hooks: { "query:after": (ctx) => void seen.push(`config ${ctx.query.sql}`) },
    })
    const off = hooked.hook("query:after", (ctx) => void seen.push(`late ${ctx.query.sql}`))
    hooked.selectFrom("users").select("id").toSQL()
    off()
    hooked.selectFrom("users").select("id").toSQL()
    expect(seen).toEqual([
      'config SELECT "id" FROM "users"',
      'late SELECT "id" FROM "users"',
      'config SELECT "id" FROM "users"',
    ])
  })
})

describe("execution", () => {
  it("many() without a driver throws MissingDriverError", async () => {
    await expect(db.selectFrom("users").many()).rejects.toBeInstanceOf(MissingDriverError)
  })

  it("raw runs an sql template through the driver", async () => {
    const { driver, log } = recordingDriver()
    const live = sumak({ dialect: pgDialect(), schema, driver })
    expect(live.raw`SELECT ${1} AS x`.toSQL()).toEqual({ sql: "SELECT $1 AS x", params: [1] })
    expect(await live.raw<{ id: number }>`SELECT ${7}`.many()).toEqual([{ id: 1, name: "a" }])
    expect(log).toEqual(["query SELECT $1 [7]"])
  })

  it("transaction hands the callback the same typed object and commits", async () => {
    const { driver, log } = recordingDriver()
    const live = sumak({ dialect: pgDialect(), schema, driver })
    const row = await live.transaction(async (t) => {
      expectTypeOf(t).toEqualTypeOf<Transaction<typeof schema, "pg">>()
      expectTypeOf(t).toExtend<typeof live>()
      const inserted = await t
        .insertInto("users")
        .values({ name: "x", email: "e" })
        .returning("id")
        .one()
      await t
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(inserted.id))
        .exec()
      return inserted
    })
    expect(row).toEqual({ id: 1, name: "a" })
    expect(log).toEqual([
      "execute BEGIN []",
      'query INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id" ["x","e"]',
      'execute DELETE FROM "users" WHERE ("id" = $1) [1]',
      "execute COMMIT []",
    ])
  })

  it("transaction rolls back when the callback throws", async () => {
    const { driver, log } = recordingDriver()
    const live = sumak({ dialect: pgDialect(), schema, driver })
    await expect(
      live.transaction(async (t) => {
        await t.insertInto("users").values({ name: "x", email: "e" }).exec()
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")
    expect(log.at(-1)).toBe("execute ROLLBACK []")
    expect(log).not.toContain("execute COMMIT []")
  })

  it("softDelete needs the plugin", () => {
    expect(() => db.softDelete("users")).toThrow(/requires the softDelete plugin/)
    const soft = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { items: { id: serial().primaryKey(), deleted_at: timestamp() } },
      }),
      plugins: [softDelete({ tables: ["items"] })],
    })
    expect(
      soft
        .softDelete("items")
        .where(({ items }) => items.id.eq(1))
        .toSQL(),
    ).toEqual({
      sql: 'UPDATE "items" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND ("deleted_at" IS NULL))',
      params: [1],
    })
  })

  it("values() is a source for selectFrom", () => {
    expect(
      db
        .selectFrom(db.values("v", [{ a: 1, b: "x" }]))
        .selectAll()
        .toSQL(),
    ).toEqual({
      sql: 'SELECT * FROM (VALUES ($1, $2)) AS "v" ("a", "b")',
      params: [1, "x"],
    })
  })
})
