import { describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidQueryError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { exists, placeholder, sql } from "../../src/index.ts"
import { planMigration } from "../../src/migrate.ts"
import { count, jsonAgg, max } from "../../src/mysql.ts"
import { jsonArrayFrom, jsonObjectFrom } from "../../src/query/json-from.ts"
import { integer, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { cases, dbFor, engineNames } from "./json-from-cases.ts"

const expected = {
  "an ordered array with a limit": {
    pg: {
      sql: `SELECT "id" AS "id", (SELECT coalesce(json_agg("sumak_r" ORDER BY "sumak_t"."sumak_o"), '[]') FROM (SELECT "id", "title", ROW_NUMBER() OVER (ORDER BY "id" DESC) AS "sumak_o" FROM "posts" WHERE (("userId" = "users"."id") AND ("title" != $1)) ORDER BY "id" DESC LIMIT $2) AS "sumak_t" CROSS JOIN LATERAL (SELECT "sumak_t"."id", "sumak_t"."title") AS "sumak_r") AS "posts" FROM "users"`,
      params: ["x", 2],
    },
    mysql: {
      sql: "SELECT `id` AS `id`, coalesce((SELECT JSON_ARRAYAGG(JSON_OBJECT('id', `sumak_t`.`id`, 'title', `sumak_t`.`title`)) OVER (ORDER BY `sumak_t`.`sumak_o` ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM (SELECT `id`, `title`, ROW_NUMBER() OVER (ORDER BY `id` DESC) AS `sumak_o` FROM `posts` WHERE ((`userId` = `users`.`id`) AND (`title` != ?)) ORDER BY `id` DESC LIMIT ?) AS `sumak_t` LIMIT 1), JSON_ARRAY()) AS `posts` FROM `users`",
      params: ["x", 2],
    },
    mariadb: {
      sql: "SET STATEMENT group_concat_max_len=4294967295 FOR SELECT `id` AS `id`, (SELECT coalesce(JSON_ARRAYAGG(JSON_OBJECT('id', `id`, 'title', `title`) ORDER BY `id` DESC LIMIT ?), JSON_ARRAY()) FROM `posts` WHERE ((`userId` = `users`.`id`) AND (`title` != ?))) AS `posts`, @@max_allowed_packet AS `sumak_packet` FROM `users`",
      params: [2, "x"],
    },
    sqlite: {
      sql: `SELECT "id" AS "id", (SELECT json_group_array(json_object('id', "sumak_t"."id", 'title', "sumak_t"."title") ORDER BY "sumak_t"."sumak_o") FROM (SELECT "id", "title", ROW_NUMBER() OVER (ORDER BY "id" DESC) AS "sumak_o" FROM "posts" WHERE (("userId" = "users"."id") AND ("title" != ?)) ORDER BY "id" DESC LIMIT ?) AS "sumak_t") AS "posts" FROM "users"`,
      params: ["x", 2],
    },
    mssql: {
      sql: `SELECT [id] AS [id], JSON_QUERY(coalesce((SELECT TOP (@p0) [id] AS [id], [title] AS [title] FROM [posts] WHERE (([userId] = [users].[id]) AND ([title] != @p1)) ORDER BY [posts].[id] DESC FOR JSON PATH, INCLUDE_NULL_VALUES), N'[]')) AS [posts] FROM [users]`,
      params: [2, "x"],
    },
  },
  "an array without an order": {
    pg: {
      sql: `SELECT (SELECT coalesce(json_agg("sumak_r"), '[]') FROM (SELECT "id", "userId", "title" FROM "posts" WHERE ("userId" = "users"."id")) AS "sumak_t" CROSS JOIN LATERAL (SELECT "sumak_t"."id", "sumak_t"."userId", "sumak_t"."title") AS "sumak_r") AS "posts" FROM "users"`,
      params: [],
    },
    mysql: {
      sql: "SELECT (SELECT coalesce(JSON_ARRAYAGG(JSON_OBJECT('id', `sumak_t`.`id`, 'userId', `sumak_t`.`userId`, 'title', `sumak_t`.`title`)), JSON_ARRAY()) FROM (SELECT `id`, `userId`, `title` FROM `posts` WHERE (`userId` = `users`.`id`)) AS `sumak_t`) AS `posts` FROM `users`",
      params: [],
    },
    mariadb: {
      sql: "SET STATEMENT group_concat_max_len=4294967295 FOR SELECT (SELECT coalesce(JSON_ARRAYAGG(JSON_OBJECT('id', `id`, 'userId', `userId`, 'title', `title`)), JSON_ARRAY()) FROM `posts` WHERE (`userId` = `users`.`id`)) AS `posts`, @@max_allowed_packet AS `sumak_packet` FROM `users`",
      params: [],
    },
    sqlite: {
      sql: `SELECT (SELECT json_group_array(json_object('id', "sumak_t"."id", 'userId', "sumak_t"."userId", 'title', "sumak_t"."title")) FROM (SELECT "id", "userId", "title" FROM "posts" WHERE ("userId" = "users"."id")) AS "sumak_t") AS "posts" FROM "users"`,
      params: [],
    },
    mssql: {
      sql: `SELECT JSON_QUERY(coalesce((SELECT [id] AS [id], [userId] AS [userId], [title] AS [title] FROM [posts] WHERE ([userId] = [users].[id]) FOR JSON PATH, INCLUDE_NULL_VALUES), N'[]')) AS [posts] FROM [users]`,
      params: [],
    },
  },
  "an object": {
    pg: {
      sql: `SELECT (SELECT to_json("sumak_r") FROM (SELECT "name" FROM "users" WHERE ("id" = "posts"."userId") ORDER BY "id" ASC LIMIT $1) AS "sumak_t" CROSS JOIN LATERAL (SELECT "sumak_t"."name") AS "sumak_r") AS "author" FROM "posts"`,
      params: [1],
    },
    mysql: {
      sql: "SELECT (SELECT JSON_OBJECT('name', `sumak_t`.`name`) FROM (SELECT `name` FROM `users` WHERE (`id` = `posts`.`userId`) ORDER BY `id` ASC LIMIT ?) AS `sumak_t`) AS `author` FROM `posts`",
      params: [1],
    },
    mariadb: {
      sql: "SET STATEMENT group_concat_max_len=4294967295 FOR SELECT (SELECT coalesce(JSON_ARRAYAGG(JSON_OBJECT('name', `name`) ORDER BY `id` ASC LIMIT ?), JSON_ARRAY()) FROM `users` WHERE (`id` = `posts`.`userId`)) AS `author`, @@max_allowed_packet AS `sumak_packet` FROM `posts`",
      params: [1],
    },
    sqlite: {
      sql: `SELECT (SELECT json_object('name', "sumak_t"."name") FROM (SELECT "name" FROM "users" WHERE ("id" = "posts"."userId") ORDER BY "id" ASC LIMIT ?) AS "sumak_t") AS "author" FROM "posts"`,
      params: [1],
    },
    mssql: {
      sql: "SELECT JSON_QUERY((SELECT TOP (@p0) [name] AS [name] FROM [users] WHERE ([id] = [posts].[userId]) ORDER BY [users].[id] ASC FOR JSON PATH, INCLUDE_NULL_VALUES, WITHOUT_ARRAY_WRAPPER)) AS [author] FROM [posts]",
      params: [1],
    },
  },
  "two levels": {
    pg: {
      sql: `SELECT (SELECT coalesce(json_agg("sumak_r" ORDER BY "sumak_t"."sumak_o"), '[]') FROM (SELECT "id" AS "id", (SELECT coalesce(json_agg("sumak_r" ORDER BY "sumak_t"."sumak_o"), '[]') FROM (SELECT "body", ROW_NUMBER() OVER (ORDER BY "id" ASC) AS "sumak_o" FROM "comments" WHERE ("postId" = "posts"."id") ORDER BY "id" ASC LIMIT $1) AS "sumak_t" CROSS JOIN LATERAL (SELECT "sumak_t"."body") AS "sumak_r") AS "comments", ROW_NUMBER() OVER (ORDER BY "title" ASC) AS "sumak_o" FROM "posts" WHERE ("userId" = "users"."id") ORDER BY "title" ASC LIMIT $2) AS "sumak_t" CROSS JOIN LATERAL (SELECT "sumak_t"."id", "sumak_t"."comments") AS "sumak_r") AS "posts" FROM "users"`,
      params: [3, 2],
    },
    mysql: {
      sql: "SELECT coalesce((SELECT JSON_ARRAYAGG(JSON_OBJECT('id', `sumak_t`.`id`, 'comments', `sumak_t`.`comments`)) OVER (ORDER BY `sumak_t`.`sumak_o` ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM (SELECT `id` AS `id`, coalesce((SELECT JSON_ARRAYAGG(JSON_OBJECT('body', `sumak_t`.`body`)) OVER (ORDER BY `sumak_t`.`sumak_o` ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM (SELECT `body`, ROW_NUMBER() OVER (ORDER BY `id` ASC) AS `sumak_o` FROM `comments` WHERE (`postId` = `posts`.`id`) ORDER BY `id` ASC LIMIT ?) AS `sumak_t` LIMIT 1), JSON_ARRAY()) AS `comments`, ROW_NUMBER() OVER (ORDER BY `title` ASC) AS `sumak_o` FROM `posts` WHERE (`userId` = `users`.`id`) ORDER BY `title` ASC LIMIT ?) AS `sumak_t` LIMIT 1), JSON_ARRAY()) AS `posts` FROM `users`",
      params: [3, 2],
    },
    mariadb: {
      sql: "SET STATEMENT group_concat_max_len=4294967295 FOR SELECT (SELECT coalesce(JSON_ARRAYAGG(JSON_OBJECT('id', `id`, 'comments', (SELECT coalesce(JSON_ARRAYAGG(JSON_OBJECT('body', `body`) ORDER BY `id` ASC LIMIT ?), JSON_ARRAY()) FROM `comments` WHERE (`postId` = `posts`.`id`))) ORDER BY `title` ASC LIMIT ?), JSON_ARRAY()) FROM `posts` WHERE (`userId` = `users`.`id`)) AS `posts`, @@max_allowed_packet AS `sumak_packet` FROM `users`",
      params: [3, 2],
    },
    sqlite: {
      sql: `SELECT (SELECT json_group_array(json_object('id', "sumak_t"."id", 'comments', json("sumak_t"."comments")) ORDER BY "sumak_t"."sumak_o") FROM (SELECT "id" AS "id", (SELECT json_group_array(json_object('body', "sumak_t"."body") ORDER BY "sumak_t"."sumak_o") FROM (SELECT "body", ROW_NUMBER() OVER (ORDER BY "id" ASC) AS "sumak_o" FROM "comments" WHERE ("postId" = "posts"."id") ORDER BY "id" ASC LIMIT ?) AS "sumak_t") AS "comments", ROW_NUMBER() OVER (ORDER BY "title" ASC) AS "sumak_o" FROM "posts" WHERE ("userId" = "users"."id") ORDER BY "title" ASC LIMIT ?) AS "sumak_t") AS "posts" FROM "users"`,
      params: [3, 2],
    },
    mssql: {
      sql: `SELECT JSON_QUERY(coalesce((SELECT TOP (@p1) [id] AS [id], JSON_QUERY(coalesce((SELECT TOP (@p0) [body] AS [body] FROM [comments] WHERE ([postId] = [posts].[id]) ORDER BY [comments].[id] ASC FOR JSON PATH, INCLUDE_NULL_VALUES), N'[]')) AS [comments] FROM [posts] WHERE ([userId] = [users].[id]) ORDER BY [posts].[title] ASC FOR JSON PATH, INCLUDE_NULL_VALUES), N'[]')) AS [posts] FROM [users]`,
      params: [3, 2],
    },
  },
  "every shape": {
    pg: {
      sql: `SELECT (SELECT coalesce(json_agg("sumak_r" ORDER BY "sumak_t"."sumak_o"), '[]') FROM (SELECT "id", "size", "ratio", "raw", "meta", ROW_NUMBER() OVER (ORDER BY "id" ASC) AS "sumak_o" FROM "files" WHERE ("userId" = "users"."id") ORDER BY "id" ASC) AS "sumak_t" CROSS JOIN LATERAL (SELECT "sumak_t"."id"::text AS "id", "sumak_t"."size"::text AS "size", "sumak_t"."ratio", encode("sumak_t"."raw", 'hex') AS "raw", "sumak_t"."meta") AS "sumak_r") AS "files" FROM "users"`,
      params: [],
    },
    mysql: {
      sql: "SELECT coalesce((SELECT JSON_ARRAYAGG(JSON_OBJECT('id', CAST(`sumak_t`.`id` AS CHAR), 'size', CAST(`sumak_t`.`size` AS CHAR), 'ratio', CAST(`sumak_t`.`ratio` AS CHAR), 'raw', HEX(`sumak_t`.`raw`), 'meta', `sumak_t`.`meta`)) OVER (ORDER BY `sumak_t`.`sumak_o` ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM (SELECT `id`, `size`, `ratio`, `raw`, `meta`, ROW_NUMBER() OVER (ORDER BY `id` ASC) AS `sumak_o` FROM `files` WHERE (`userId` = `users`.`id`) ORDER BY `id` ASC) AS `sumak_t` LIMIT 1), JSON_ARRAY()) AS `files` FROM `users`",
      params: [],
    },
    mariadb: {
      sql: "SET STATEMENT group_concat_max_len=4294967295 FOR SELECT (SELECT coalesce(JSON_ARRAYAGG(JSON_OBJECT('id', CAST(`id` AS CHAR), 'size', CAST(`size` AS CHAR), 'ratio', `ratio`, 'raw', HEX(`raw`), 'meta', `meta`) ORDER BY `id` ASC), JSON_ARRAY()) FROM `files` WHERE (`userId` = `users`.`id`)) AS `files`, @@max_allowed_packet AS `sumak_packet` FROM `users`",
      params: [],
    },
    sqlite: {
      sql: `SELECT (SELECT json_group_array(json_object('id', CAST("sumak_t"."id" AS TEXT), 'size', "sumak_t"."size", 'ratio', CASE WHEN "sumak_t"."ratio" IS NOT NULL THEN format('%!.17g', "sumak_t"."ratio") END, 'raw', CASE WHEN "sumak_t"."raw" IS NOT NULL THEN hex("sumak_t"."raw") END, 'meta', json("sumak_t"."meta")) ORDER BY "sumak_t"."sumak_o") FROM (SELECT "id", "size", "ratio", "raw", "meta", ROW_NUMBER() OVER (ORDER BY "id" ASC) AS "sumak_o" FROM "files" WHERE ("userId" = "users"."id") ORDER BY "id" ASC) AS "sumak_t") AS "files" FROM "users"`,
      params: [],
    },
    mssql: {
      sql: `SELECT JSON_QUERY(coalesce((SELECT CONVERT(nvarchar(20), [id]) AS [id], CONVERT(nvarchar(50), [size]) AS [size], CONVERT(nvarchar(40), CAST([ratio] AS float), 3) AS [ratio], CONVERT(varchar(max), [raw], 2) AS [raw], [meta] AS [meta] FROM [files] WHERE ([userId] = [users].[id]) ORDER BY [files].[id] ASC FOR JSON PATH, INCLUDE_NULL_VALUES), N'[]')) AS [files] FROM [users]`,
      params: [],
    },
  },
}

describe("the SQL of jsonArrayFrom() and jsonObjectFrom()", () => {
  for (const [name, make] of Object.entries(cases)) {
    it.each(engineNames)(`prints ${name} on %s`, (engine) => {
      expect(make(dbFor(engine)).toSQL()).toMatchObject(
        expected[name as keyof typeof expected][engine],
      )
    })
  }

  it("clamps the limit of an object to one row", () => {
    const db = dbFor("sqlite")
    const { sql: printed, params } = db
      .selectFrom("users")
      .select({ first: jsonObjectFrom(db.selectFrom("posts").select("id").limit(9)) })
      .toSQL()
    expect(printed).toContain("LIMIT ?)")
    expect(params).toEqual([1])
  })

  it("takes a placeholder as the limit of an array, and refuses it for an object", () => {
    for (const engine of engineNames) {
      const db = dbFor(engine)
      const posts = db.selectFrom("posts").select("id").limit(placeholder("n"))
      const compiled = db
        .selectFrom("users")
        .select({ rows: jsonArrayFrom(posts) })
        .toCompiled<{ n: number }>()
      expect(compiled({ n: 4 }).params).toEqual([4])
      expect(() => jsonObjectFrom(posts)).toThrow(InvalidQueryError)
    }
  })

  it.each(engineNames)("changes only white space in the pretty layout on %s", (engine) => {
    const bare = (text: string) => text.replace(/\s+/g, "")
    for (const make of Object.values(cases)) {
      const query = make(dbFor(engine))
      const pretty = query.toSQL({ pretty: true })
      expect(bare(pretty.sql)).toBe(bare(query.toSQL().sql))
      expect(pretty.params).toEqual(query.toSQL().params)
    }
  })

  it("reads one row into an object even when the query keeps ties", () => {
    for (const engine of engineNames) {
      const db = dbFor(engine)
      const tied = db.selectFrom("posts").select("id").orderBy("title").limit(1, { withTies: true })
      const { sql: printed } = db
        .selectFrom("users")
        .select({ first: jsonObjectFrom(tied) })
        .toSQL()
      expect(printed).not.toMatch(/WITH TIES|sumak_rank/)
    }
  })

  it("keeps the ties of an array, except on MariaDB", () => {
    const print = (engine: (typeof engineNames)[number]) => {
      const db = dbFor(engine)
      const tied = db.selectFrom("posts").select("id").orderBy("title").limit(2, { withTies: true })
      return db
        .selectFrom("users")
        .select({ rows: jsonArrayFrom(tied) })
        .toSQL().sql
    }
    expect(print("pg")).toContain("FETCH FIRST $1 ROWS WITH TIES")
    expect(print("mssql")).toContain("TOP (@p0) WITH TIES")
    for (const engine of ["mysql", "sqlite"] as const) expect(print(engine)).toContain("sumak_rank")
    expect(() => print("mariadb")).toThrow(UnsupportedDialectFeatureError)
  })

  it("uses the physical column in the query and the schema key in the object", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({
        casing: "snake_case",
        tables: {
          users: { id: serial().primaryKey() },
          posts: { id: serial().primaryKey(), userId: integer().notNull() },
        },
      }),
    })
    const { sql: printed } = db
      .selectFrom("users")
      .select(({ users }) => ({
        posts: jsonArrayFrom(
          db
            .selectFrom("posts")
            .select("userId")
            .where(({ posts }) => posts.userId.eq(users.id)),
        ),
      }))
      .toSQL()
    expect(printed).toContain("json_object('userId', ")
    expect(printed).toContain('"user_id" = "users"."id"')
  })

  it("splits a row of more columns than a SQLite function takes", () => {
    const columns = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`c${i}`, integer()]))
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({ tables: { wide: { id: serial().primaryKey(), ...columns } } }),
    }) as any
    const { sql: printed } = db
      .selectFrom("wide")
      .select({ rows: jsonArrayFrom(db.selectFrom("wide").selectAll()) })
      .toSQL()
    expect(printed).toContain("json_insert(json_object(")
    expect(printed).toContain("c59")
  })
})

describe("what a nested query cannot be", () => {
  const db = dbFor("pg")
  const posts = () => db.selectFrom("posts").select("id")
  const nested = (query: any, on = db) =>
    on.selectFrom("users").select({ rows: jsonArrayFrom(query) })
  const refused = (query: { toSQL(): unknown }, message: RegExp) => {
    expect(() => query.toSQL()).toThrow(InvalidQueryError)
    expect(() => query.toSQL()).toThrow(message)
  }

  it("refuses distinct, distinctOn and set operations", () => {
    refused(nested(posts().distinct()), /distinct\(\)/)
    refused(nested(posts().distinctOn("id")), /distinctOn\(\)/)
    refused(nested(posts().unionAll(posts())), /set operation/)
  })

  it("refuses option() on SQL Server, which takes it once for the statement", () => {
    const on = dbFor("mssql")
    const hinted = on
      .selectFrom("posts")
      .select("id")
      .option({ mssql: ["RECOMPILE"] })
    refused(nested(hinted, on), /option\(\) belongs to the whole statement/)
  })

  it("refuses an output without a name, a name used twice and a reserved name", () => {
    const base = posts().build()
    const using = (columns: unknown[]) => nested({ build: () => ({ ...base, columns }) })
    const id = { type: "column_ref", column: "id" }
    refused(using([{ type: "literal", value: 1 }]), /needs a name/)
    refused(using([id, id]), /selects "id" twice/)
    refused(using([{ ...id, alias: "sumak_x" }]), /sumak_ is reserved/)
  })

  it("refuses * over columns the schema does not know", () => {
    const base = posts().build()
    const unknown = { ...base, columns: [], from: { type: "table_ref", name: "elsewhere" } }
    refused(nested({ build: () => unknown }), /unknown columns/)
  })

  it("refuses names a JSON path cannot hold", () => {
    const named = (engine: "mssql" | "sqlite" | "pg", name: string) => {
      const on = dbFor(engine)
      const query = on.selectFrom("posts").select(({ posts }) => ({ [name]: posts.id }))
      return nested(query, on)
    }
    refused(named("mssql", "a.b"), /SQL Server/)
    refused(named("sqlite", 'a"b'), /SQLite/)
    expect(() => named("pg", 'a."b').toSQL()).not.toThrow()
  })

  it("refuses an array of binary values", () => {
    refused(nested(db.selectFrom("files").select("chunks")), /array of binary values/)
  })

  it("refuses JSON in a statement that removes duplicate rows", () => {
    refused(nested(posts()).distinct(), /cannot be compared/)
    refused(nested(posts()).union(nested(posts())), /cannot be compared/)
    refused(nested(posts()).distinctOn("rows" as never), /cannot be compared/)
    expect(() => nested(posts()).unionAll(nested(posts())).toSQL()).not.toThrow()
  })

  it("refuses a query that is not a SELECT", () => {
    expect(() => jsonArrayFrom({ build: () => ({ type: "insert" }) } as never)).toThrow(
      InvalidQueryError,
    )
  })

  it("is refused outside a select list", () => {
    const rows = jsonArrayFrom(posts())
    const only = /only as an item of a select list/
    const users = () => db.selectFrom("users").select("id")
    refused(
      users().where(() => (rows as any).isNull()),
      only,
    )
    refused(
      users().orderBy(() => rows as any),
      only,
    )
    refused(users().select({ n: count(rows as any) }), only)
    refused(users().select({ n: sql`${rows as any}` }), only)
    refused(db.insertInto("comments").values({ postId: 1, body: rows as any }), only)
    refused(
      db
        .update("comments")
        .set({ body: rows as any })
        .allRows(),
      only,
    )
    refused(
      db
        .insertInto("comments")
        .values({ postId: 1 })
        .returning(() => ({ rows }) as any),
      only,
    )
  })

  it("is allowed in a derived table, a CTE and an EXISTS", () => {
    const inner = nested(posts())
    expect(() => db.selectFrom(inner.as("d")).selectAll().toSQL()).not.toThrow()
    expect(() =>
      db
        .selectFrom("users")
        .select("id")
        .where(() => exists(inner))
        .toSQL(),
    ).not.toThrow()
  })

  it("is refused in the body of a view", () => {
    const withView = defineSchema({
      tables: { users: { id: serial().primaryKey() } },
    }).views(({ db: v }: any) => ({
      nested: v
        .selectFrom("users")
        .select({ all: jsonArrayFrom(v.selectFrom("users").select("id")) }),
    })) as any
    const on = sumak({ dialect: sqliteDialect(), schema: withView })
    expect(() => planMigration(on, {}, withView)).toThrow(/a view cannot select/)
  })
})

describe("NULLS ordering inside a nested query", () => {
  const print = (engine: (typeof engineNames)[number]) => {
    const db = dbFor(engine)
    const rows = db.selectFrom("posts").select("id").orderBy("title", "ASC", "LAST")
    return db
      .selectFrom("users")
      .select({ rows: jsonArrayFrom(rows) })
      .toSQL().sql
  }

  it("prints a key in front where the engine has no NULLS LAST", () => {
    expect(print("pg")).toContain('OVER (ORDER BY "title" ASC NULLS LAST)')
    expect(print("mysql")).toContain("OVER (ORDER BY `title` IS NULL, `title` ASC)")
    expect(print("mariadb")).toContain("ORDER BY `title` IS NULL, `title` ASC), JSON_ARRAY())")
  })
})

describe("MariaDB", () => {
  const db = dbFor("mariadb")
  const PREFIX = "SET STATEMENT group_concat_max_len=4294967295 FOR "

  it("lifts the length limit of a flat jsonAgg() too", () => {
    expect(
      db
        .selectFrom("posts")
        .select(({ posts }) => ({ all: jsonAgg(posts.id) }))
        .toSQL().sql,
    ).toBe(
      `${PREFIX}SELECT JSON_ARRAYAGG(\`id\`) AS \`all\`, @@max_allowed_packet AS \`sumak_packet\` FROM \`posts\``,
    )
    expect(db.selectFrom("posts").select("id").toSQL().sql).toBe("SELECT `id` FROM `posts`")
    expect(
      dbFor("mysql")
        .selectFrom("posts")
        .select(({ posts }) => ({ all: jsonAgg(posts.id) }))
        .toSQL().sql,
    ).toBe("SELECT JSON_ARRAYAGG(`id`) AS `all` FROM `posts`")
  })

  it("measures every branch of a UNION ALL", () => {
    const one = () =>
      db.selectFrom("users").select({ rows: jsonArrayFrom(db.selectFrom("posts").select("id")) })
    const { sql: printed } = one().unionAll(one()).toSQL()
    expect(printed.split("@@max_allowed_packet").length - 1).toBe(2)
    expect(printed.split("SET STATEMENT").length - 1).toBe(1)
  })

  it("refuses a nested query that groups or computes over its rows", () => {
    const posts = () => db.selectFrom("posts")
    const nested = (query: any) => () =>
      db
        .selectFrom("users")
        .select({ rows: jsonArrayFrom(query) })
        .toSQL()
    const grouped = posts().select("userId").groupBy("userId")
    expect(nested(grouped)).toThrow(UnsupportedDialectFeatureError)
    expect(nested(posts().select(({ posts: p }) => ({ m: max(p.id) })))).toThrow(
      UnsupportedDialectFeatureError,
    )
    expect(
      nested(
        posts().select(({ posts: p }) => ({
          m: max(p.id).over({ partitionBy: [p.userId] }),
        })),
      ),
    ).toThrow(UnsupportedDialectFeatureError)
    const cte = db.selectFrom("posts").select("id")
    expect(nested(posts().with("c", cte).select("id"))).toThrow(UnsupportedDialectFeatureError)
    expect(() =>
      dbFor("mysql")
        .selectFrom("users")
        .select({ rows: jsonArrayFrom(grouped) })
        .toSQL(),
    ).not.toThrow()
  })
})
