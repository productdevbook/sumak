import { describe, expect, expectTypeOf, it } from "vitest"

import { typedAdd, typedLit } from "../../src/ast/typed-expression.ts"
import { arg, createFunction } from "../../src/builder/ddl/function.ts"
import { compileDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { diffSchemas, normalizeSchema } from "../../src/migrate/diff.ts"
import type { Expression } from "../../src/query/expression.ts"
import { schemaRoot } from "../../src/query/schema-root.ts"
import type { RowOf } from "../../src/query/select.ts"
import { sql } from "../../src/query/sql.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema, managedKinds } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import type {
  FunctionNames,
  ReadableDb,
  TableNames,
  ViewNames,
  WritableDb,
} from "../../src/schema/schema-types.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

function typeOnly(_check: () => void): void {}

const userRole = namedEnum("user_role", ["admin", "member"])

const base = defineSchema({
  enums: [userRole],
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      role: userRole.column().notNull(),
      active: boolean().notNull(),
      email: text(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull().references("users", "id").onDelete("CASCADE"),
      title: text().notNull(),
      price: integer().notNull(),
    },
  },
})

const priceWithTax = () =>
  createFunction("price_with_tax")
    .args({ net: arg("integer") })
    .returns("integer")
    .languageSql()
    .body(({ net }) => typedAdd(net, typedLit(1)))
    .build()

const logChange = () =>
  createFunction("log_change")
    .returns("trigger")
    .languagePlpgsql()
    .rawBody("BEGIN RETURN NEW; END")
    .build()

const schema = base
  .functions(() => ({ priceWithTax: priceWithTax(), logChange: logChange() }))
  .views(({ db }) => ({
    activeUsers: db
      .selectFrom("users")
      .where(({ users }) => users.active.eq(true))
      .select("id", "name", "email"),
  }))
  .views(({ db }) => ({
    activeNames: db.selectFrom("activeUsers").select("name"),
    postCounts: db
      .selectFrom("posts")
      .innerJoin("activeUsers", ({ posts, activeUsers }) => activeUsers.id.eq(posts.userId))
      .select(({ activeUsers, posts }) => ({ name: activeUsers.name, price: posts.price })),
  }))
  .rls({ posts: "enable" })
  .triggers(({ createTrigger }) => [
    createTrigger("posts_log")
      .on("posts")
      .after("UPDATE", "title", "price")
      .forEachRow()
      .executeFunction("logChange")
      .build(),
  ])
  .policies(({ createPolicy }) => [
    createPolicy("posts_own")
      .on("posts")
      .for("SELECT")
      .using(sql`"userId" = 1`)
      .build(),
  ])

const db = sumak({ dialect: pgDialect(), schema })
const q = schemaRoot(schema, { dialect: pgDialect(), compile: (node) => db.compile(node) })
type S = typeof schema

describe("views and functions are typed from the schema", () => {
  it("a view's row type is the row of its query", () => {
    const query = q.selectFrom("activeUsers").selectAll()
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{
      id: number
      name: string
      email: string | null
    }>()
  })

  it("a view reads an earlier view", () => {
    const query = q.selectFrom("activeNames").selectAll()
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ name: string }>()
    expect(query.toSQL().sql).toBe('SELECT * FROM "activeNames"')
  })

  it("a view joined into a view keeps both sides' types", () => {
    const query = q.selectFrom("postCounts").selectAll()
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ name: string; price: number }>()
  })

  it("joins a view like a table", () => {
    const query = q
      .selectFrom("posts")
      .leftJoin("activeUsers", ({ posts, activeUsers }) => activeUsers.id.eq(posts.userId))
      .select(({ posts, activeUsers }) => ({ title: posts.title, who: activeUsers.name }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ title: string; who: string | null }>()
    expect(query.toSQL().sql).toBe(
      'SELECT "posts"."title" AS "title", "activeUsers"."name" AS "who" FROM "posts" LEFT JOIN "activeUsers" ON ("activeUsers"."id" = "posts"."userId")',
    )
  })

  it("tells tables from views: only tables are writable", () => {
    expectTypeOf<TableNames<S>>().toEqualTypeOf<"users" | "posts">()
    expectTypeOf<ViewNames<S>>().toEqualTypeOf<"activeUsers" | "activeNames" | "postCounts">()
    expectTypeOf<FunctionNames<S>>().toEqualTypeOf<"priceWithTax" | "logChange">()
    expectTypeOf<keyof WritableDb<S>>().toEqualTypeOf<"users" | "posts">()
    expectTypeOf<keyof ReadableDb<S>>().toEqualTypeOf<
      "users" | "posts" | "activeUsers" | "activeNames" | "postCounts"
    >()
    typeOnly(() => {
      // @ts-expect-error a view is not a writable table
      type _ = WritableDb<S>["activeUsers"]
    })
  })

  it("a schema function is a typed call with a scalar result", () => {
    const call = q.fn.priceWithTax({ net: 5 })
    expectTypeOf(call).toEqualTypeOf<Expression<number>>()
    const query = q
      .selectFrom("posts")
      .select(({ posts }) => ({ gross: q.fn.priceWithTax({ net: posts.price }) }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ gross: number }>()
    expect(query.toSQL().sql).toBe('SELECT price_with_tax("price") AS "gross" FROM "posts"')
    expect(
      q
        .selectFrom("posts")
        .select(() => ({ n: call }))
        .toSQL(),
    ).toEqual({
      sql: 'SELECT price_with_tax($1) AS "n" FROM "posts"',
      params: [5],
    })
  })

  it("refuses what the schema does not have", () => {
    typeOnly(() => {
      // @ts-expect-error no such table or view
      q.selectFrom("nope")
      // @ts-expect-error a name that is not a function of the schema
      q.fn.nope({ net: 1 })
      // @ts-expect-error the argument is a number
      q.fn.priceWithTax({ net: "x" })
      // @ts-expect-error the argument is named net
      q.fn.priceWithTax({ gross: 1 })
      // @ts-expect-error a view has no column the query did not select
      q.selectFrom("activeNames").select("id")
    })
  })
})

describe("references are checked by the types", () => {
  it("a column reference to a table or column the schema lacks does not compile", () => {
    typeOnly(() => {
      defineSchema({
        // @ts-expect-error references "no_table.id" which is not a table.column of this schema
        tables: {
          users: { id: serial().primaryKey() },
          posts: { userId: integer().references("no_table", "id") },
        },
      })
      defineSchema({
        // @ts-expect-error references "users.nope" which is not a table.column of this schema
        tables: {
          users: { id: serial().primaryKey() },
          posts: { userId: integer().references("users", "nope").notNull() },
        },
      })
      defineSchema({
        tables: {
          users: { id: serial().primaryKey() },
          posts: { userId: integer().notNull().references("users", "id").onDelete("CASCADE") },
        },
      })
    })
  })

  it("a table-level foreign key names a table and columns of the schema", () => {
    typeOnly(() => {
      const posts = defineTable(
        "posts",
        { userId: integer().notNull() },
        {
          constraints: {
            foreignKeys: [
              { columns: ["userId"], references: { table: "no_table", columns: ["id"] } },
            ],
          },
        },
      )
      defineSchema({
        // @ts-expect-error references "no_table.id" which is not a table.column of this schema
        tables: { users: { id: serial() }, posts },
      })
      const ok = defineTable(
        "posts",
        { userId: integer().notNull() },
        {
          constraints: {
            foreignKeys: [{ columns: ["userId"], references: { table: "users", columns: ["id"] } }],
          },
        },
      )
      defineSchema({ tables: { users: { id: serial() }, posts: ok } })
    })
  })

  it("constraint and index columns are columns of their table", () => {
    typeOnly(() => {
      // @ts-expect-error unknown column "nope"
      defineTable("t", { a: integer() }, { constraints: { primaryKey: ["nope"] } })
      // @ts-expect-error unknown column "nope"
      defineTable("t", { a: integer() }, { constraints: { uniques: [{ columns: ["a", "nope"] }] } })
      defineTable(
        "t",
        { a: integer() },
        // @ts-expect-error unknown column "nope"
        { indexes: [{ name: "i", columns: [{ column: "nope" }] }] },
      )
      defineTable(
        "t",
        { a: integer(), b: integer() },
        {
          constraints: { primaryKey: ["a", "b"], uniques: [["a"]] },
          indexes: [{ name: "i", columns: ["a", { column: "b", direction: "DESC" }] }],
        },
      )
    })
  })

  it("trigger and policy tables, update columns, functions and rls keys are checked", () => {
    typeOnly(() => {
      base.triggers(({ createTrigger }) => [
        // @ts-expect-error not a table of the schema
        createTrigger("t").on("nope").build(),
        // @ts-expect-error not a column of posts
        createTrigger("t").on("posts").after("UPDATE", "nope").build(),
      ])
      base
        .functions(() => ({ f: logChange() }))
        .triggers(({ createTrigger }) => [
          // @ts-expect-error not a function of the schema; an unmanaged one is { name }
          createTrigger("t").on("posts").executeFunction("nope").build(),
          createTrigger("t").on("posts").executeFunction({ name: "external" }).build(),
          createTrigger("t").on("posts").executeFunction("f").build(),
        ])
      base.policies(({ createPolicy }) => [
        // @ts-expect-error not a table of the schema
        createPolicy("p").on("nope").build(),
      ])
      // @ts-expect-error not a table of the schema
      base.rls({ nope: "enable" })
      base.rls({ users: "force" })
    })
  })
})

describe("defineSchema checks at definition time what the types cannot", () => {
  const bad = (tables: object) => () => defineSchema({ tables } as never)

  it("a column reference to a missing table or column", () => {
    expect(bad({ posts: { userId: integer().references("no_table", "id") } })).toThrow(
      /column "posts\.userId" references table "no_table", which is not in tables/,
    )
    expect(
      bad({ users: { id: serial() }, posts: { userId: integer().references("users", "nope") } }),
    ).toThrow(/references column "users\.nope", which does not exist/)
  })

  it("a foreign key, key or index naming a missing column", () => {
    const columns = { a: integer() }
    const opts = (o: object) => defineTable("t", columns, o as never)
    expect(bad({ t: opts({ constraints: { primaryKey: ["x"] } }) })).toThrow(
      /primary key of "t" names column "x"/,
    )
    expect(bad({ t: opts({ constraints: { uniques: [["a", "x"]] } }) })).toThrow(
      /unique constraint of "t" names column "x"/,
    )
    expect(bad({ t: opts({ indexes: [{ name: "i", columns: ["x"] }] }) })).toThrow(
      /index "i" of "t" names column "x"/,
    )
    expect(
      bad({
        t: opts({
          constraints: {
            foreignKeys: [
              { name: "fk", columns: ["a"], references: { table: "u", columns: ["id"] } },
            ],
          },
        }),
      }),
    ).toThrow(/foreign key "fk" of "t" references table "u"/)
  })

  it("a view that is not a query, has a table's name, or is defined twice", () => {
    expect(() => base.views(() => ({ x: 1 as never }))).toThrow(/must be a query/)
    expect(() => base.views(({ db }) => ({ users: db.selectFrom("posts").select("id") }))).toThrow(
      /view "users" has the name of a table/,
    )
    const once = base.views(({ db }) => ({ v: db.selectFrom("posts").select("id") }))
    expect(() => once.views(({ db }) => ({ v: db.selectFrom("posts").select("id") }))).toThrow(
      /view "v" is defined twice/,
    )
  })

  it("a trigger on a table the schema lacks, a policy without rls", () => {
    const fns = base.functions(() => ({ f: logChange() }))
    expect(() =>
      fns.triggers(({ createTrigger }) => [
        createTrigger("t")
          .on("nope" as never)
          .executeFunction("f")
          .build(),
      ]),
    ).toThrow(/trigger "t" is on "nope", which is not a table of this schema/)
    expect(() =>
      fns.triggers(({ createTrigger }) => [
        createTrigger("t")
          .on("posts")
          .executeFunction("zzz" as never)
          .build(),
      ]),
    ).toThrow(/"zzz" is not a function of this schema/)
    expect(() =>
      base.policies(({ createPolicy }) => [createPolicy("p").on("posts").build()]),
    ).toThrow(/policy "p" is on "posts" but rls is not enabled for it/)
  })

  it("a function key used twice, a function defined twice", () => {
    const one = base.functions(() => ({ f: priceWithTax() }))
    expect(() => one.functions(() => ({ f: logChange() }))).toThrow(
      /function key "f" is used twice/,
    )
    expect(() => one.functions(() => ({ g: priceWithTax() }))).toThrow(/defined twice/)
  })

  it("a view binds only values a statement can carry", () => {
    expect(() =>
      base.views(({ db }) => ({
        v: db
          .selectFrom("posts")
          .where(({ posts }) => posts.title.eq(new Date() as never))
          .select("id"),
      })),
    ).toThrow(/view "v" binds a object value/)
    expect(() =>
      base.views(({ db }) => ({
        v: db
          .selectFrom("posts")
          .where(sql`"price" > ${5}`)
          .select("id"),
      })),
    ).toThrow(/view "v" has a sql`...` with interpolated values/)
  })

  it("a view cannot be run or compiled from inside the schema", () => {
    expect(
      () => base.views(({ db }) => ({ v: db.selectFrom("posts").select("id") })).objects.views["v"],
    ).not.toThrow()
    let query: { toSQL(): unknown } | undefined
    base.views(({ db }) => {
      query = db.selectFrom("posts").select("id")
      return { v: query as never }
    })
    expect(() => query!.toSQL()).toThrow(/a view is a query to define/)
  })
})

describe("one normalised form", () => {
  it("is computed by defineSchema and read as is by sumak, migrate and the diff", () => {
    expect(schema.normalized.posts!.columns["userId"]!._def.references).toEqual({
      table: "users",
      column: "id",
      onDelete: "CASCADE",
    })
    expect(normalizeSchema(schema.normalized)).toBe(schema.normalized)
    expect(db.definition.normalized).toBe(schema.normalized)
    expect(base.views(() => ({})).normalized).toBe(base.normalized)
  })

  it("the tables option and a plain record still work behind the same adapter", () => {
    const tables = { users: { id: serial().primaryKey() } }
    const viaTables = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })
    expect(Object.keys(viaTables.definition.normalized)).toEqual(["users"])
    const plain = diffSchemas({}, tables).map((n) => compileDDL(db, n).sql)
    const viaSchema = diffSchemas({}, defineSchema({ tables })).map((n) => compileDDL(db, n).sql)
    expect(plain).toEqual(viaSchema)
  })
})

describe("migration of the chained form equals the legacy form", () => {
  it("emits the same statements for views, functions, triggers, rls and policies", async () => {
    const { createView } = await import("../../src/builder/ddl/create-view.ts")
    const { createTrigger } = await import("../../src/builder/ddl/trigger.ts")
    const { createPolicy } = await import("../../src/builder/ddl/policy.ts")
    const probe = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ enums: [userRole], tables: base.tables }),
    })
    const legacy = defineSchema({
      enums: [userRole],
      tables: base.tables,
      functions: [priceWithTax(), logChange()],
      views: {
        activeUsers: createView("activeUsers")
          .asSelect(probe.selectFrom("users").select("id", "name", "email").build())
          .build(),
      },
      triggers: [
        createTrigger("posts_log")
          .on("posts")
          .after("UPDATE", "title", "price")
          .forEachRow()
          .executeFunction("log_change")
          .build(),
      ],
      rls: { posts: "enable" },
      policies: [
        createPolicy("posts_own")
          .on("posts")
          .for("SELECT")
          .using(sql`"userId" = 1`)
          .build(),
      ],
    })
    const chained = base
      .functions(() => ({ a: priceWithTax(), b: logChange() }))
      .views(({ db: root }) => ({
        activeUsers: root.selectFrom("users").select("id", "name", "email"),
      }))
      .triggers(({ createTrigger: trigger }) => [
        trigger("posts_log")
          .on("posts")
          .after("UPDATE", "title", "price")
          .forEachRow()
          .executeFunction("b")
          .build(),
      ])
      .rls({ posts: "enable" })
      .policies(({ createPolicy: policy }) => [
        policy("posts_own")
          .on("posts")
          .for("SELECT")
          .using(sql`"userId" = 1`)
          .build(),
      ])
    const statements = (s: typeof legacy) => diffSchemas({}, s).map((n) => compileDDL(db, n).sql)
    expect(statements(chained)).toEqual(statements(legacy))
    expect(statements(chained)).toContain(
      'CREATE VIEW "activeUsers" AS SELECT "id", "name", "email" FROM "users"',
    )
  })

  it("writes a value of a view's WHERE into the statement", () => {
    const sqls = diffSchemas({}, schema).map((n) => compileDDL(db, n))
    const view = sqls.find((s) => s.sql.startsWith('CREATE VIEW "activeUsers"'))!
    expect(view).toEqual({
      sql: 'CREATE VIEW "activeUsers" AS SELECT "id", "name", "email" FROM "users" WHERE ("active" = TRUE)',
      params: [],
    })
    const order = sqls.map((s) => s.sql.split(" ").slice(0, 3).join(" "))
    expect(order.indexOf('CREATE VIEW "activeUsers"')).toBeLessThan(
      order.indexOf('CREATE VIEW "activeNames"'),
    )
  })

  it("a materialized view, filled or not", () => {
    const m = base.views(({ db: root, materialized }) => ({
      totals: materialized(root.selectFrom("posts").select("userId")),
      empty: materialized(root.selectFrom("posts").select("id"), { withData: false }),
    }))
    const out = diffSchemas({}, m).map((n) => compileDDL(db, n).sql)
    expect(out).toContain('CREATE MATERIALIZED VIEW "totals" AS SELECT "userId" FROM "posts"')
    expect(out).toContain(
      'CREATE MATERIALIZED VIEW "empty" AS SELECT "id" FROM "posts" WITH NO DATA',
    )
    const query = schemaRoot(m, { dialect: pgDialect(), compile: (n) => db.compile(n) })
      .selectFrom("totals")
      .selectAll()
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ userId: number }>()
  })

  it("a view written as SQL has untyped rows", () => {
    const raw = base.views(({ fromSql }) => ({ legacy: fromSql(sql`SELECT 1 AS a`) }))
    const out = diffSchemas({}, raw).map((n) => compileDDL(db, n).sql)
    expect(out).toContain('CREATE VIEW "legacy" AS SELECT 1 AS a')
    const query = schemaRoot(raw, { dialect: pgDialect(), compile: (n) => db.compile(n) })
      .selectFrom("legacy")
      .selectAll()
    expect(query.toSQL().sql).toBe('SELECT * FROM "legacy"')
  })
})

describe("keys that are absent stay not managed", () => {
  it("a kind is managed once its method is called, even with nothing in it", () => {
    expect([...managedKinds(base)]).toEqual(["enums"])
    expect([...managedKinds(base.views(() => ({})))].sort()).toEqual(["enums", "views"])
    expect([...managedKinds(base.functions(() => ({})).rls({}))].sort()).toEqual([
      "enums",
      "functions",
      "rls",
    ])
    expect([...managedKinds(defineSchema({ tables: {} }))]).toEqual([])
    expect([...managedKinds(defineSchema({ tables: {}, enums: [] }))]).toEqual(["enums"])
    expect([...managedKinds(schema)].sort()).toEqual([
      "enums",
      "functions",
      "policies",
      "rls",
      "triggers",
      "views",
    ])
  })

  it("the schema and what it builds on are frozen and unchanged by chaining", () => {
    const next = base.views(({ db: root }) => ({ v: root.selectFrom("posts").select("id") }))
    expect(Object.isFrozen(next)).toBe(true)
    expect(Object.keys(base.objects.views)).toEqual([])
    expect(Object.keys(next.objects.views)).toEqual(["v"])
  })
})
