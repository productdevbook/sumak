import { describe, expect, it } from "vitest"

import type { SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import { FEATURES } from "../../src/dialect/features.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { SumakError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { selectNode } from "../helpers/nodes.ts"
import { expectSql, roots } from "../query/fixture.ts"

const users = (q: (typeof roots)["pg"]) => q.selectFrom("users").select("id")
const posts = (q: (typeof roots)["pg"]) => q.selectFrom("posts").select("id")

function node(table: string): SelectNode {
  return {
    ...createSelectNode(),
    columns: [{ type: "column_ref", column: "id" }],
    from: { type: "table_ref", name: table },
  }
}

describe("set operations keep the grouping the builder wrote", () => {
  it("groups the left side when INTERSECT follows UNION", () => {
    expectSql((q) => users(q).union(posts(q)).intersect(posts(q)), {
      pg: [
        '(SELECT "id" FROM "users" UNION SELECT "id" FROM "posts") INTERSECT SELECT "id" FROM "posts"',
      ],
      mysql: [
        "(SELECT `id` FROM `users` UNION SELECT `id` FROM `posts`) INTERSECT SELECT `id` FROM `posts`",
      ],
      sqlite: [
        'SELECT * FROM (SELECT "id" FROM "users" UNION SELECT "id" FROM "posts") INTERSECT SELECT "id" FROM "posts"',
      ],
      mssql: [
        "(SELECT [id] FROM [users] UNION SELECT [id] FROM [posts]) INTERSECT SELECT [id] FROM [posts]",
      ],
    })
  })

  it("groups a right operand that is itself a compound", () => {
    expectSql((q) => users(q).except(posts(q).union(posts(q))), {
      pg: [
        'SELECT "id" FROM "users" EXCEPT (SELECT "id" FROM "posts" UNION SELECT "id" FROM "posts")',
      ],
      mysql: [
        "SELECT `id` FROM `users` EXCEPT (SELECT `id` FROM `posts` UNION SELECT `id` FROM `posts`)",
      ],
      sqlite: [
        'SELECT "id" FROM "users" EXCEPT SELECT * FROM (SELECT "id" FROM "posts" UNION SELECT "id" FROM "posts")',
      ],
      mssql: [
        "SELECT [id] FROM [users] EXCEPT (SELECT [id] FROM [posts] UNION SELECT [id] FROM [posts])",
      ],
    })
  })

  it("groups the left side when UNION follows INTERSECT", () => {
    expectSql((q) => users(q).intersect(posts(q)).union(posts(q)), {
      pg: [
        '(SELECT "id" FROM "users" INTERSECT SELECT "id" FROM "posts") UNION SELECT "id" FROM "posts"',
      ],
      mysql: [
        "(SELECT `id` FROM `users` INTERSECT SELECT `id` FROM `posts`) UNION SELECT `id` FROM `posts`",
      ],
      sqlite: [
        'SELECT * FROM (SELECT "id" FROM "users" INTERSECT SELECT "id" FROM "posts") UNION SELECT "id" FROM "posts"',
      ],
      mssql: [
        "(SELECT [id] FROM [users] INTERSECT SELECT [id] FROM [posts]) UNION SELECT [id] FROM [posts]",
      ],
    })
  })

  it("leaves a chain of the same operator alone", () => {
    expectSql((q) => users(q).union(posts(q)).union(posts(q)), {
      pg: [
        'SELECT "id" FROM "users" UNION SELECT "id" FROM "posts" UNION SELECT "id" FROM "posts"',
      ],
      mysql: [
        "SELECT `id` FROM `users` UNION SELECT `id` FROM `posts` UNION SELECT `id` FROM `posts`",
      ],
      sqlite: [
        'SELECT "id" FROM "users" UNION SELECT "id" FROM "posts" UNION SELECT "id" FROM "posts"',
      ],
      mssql: [
        "SELECT [id] FROM [users] UNION SELECT [id] FROM [posts] UNION SELECT [id] FROM [posts]",
      ],
    })
  })

  it("keeps parameters in the order they print", () => {
    expectSql(
      (q) =>
        users(q)
          .where(({ users }) => users.age.gt(1))
          .union(posts(q).where(({ posts }) => posts.views.gt(2)))
          .intersect(posts(q).where(({ posts }) => posts.views.gt(3))),
      {
        pg: [
          '(SELECT "id" FROM "users" WHERE ("age" > $1) UNION SELECT "id" FROM "posts" WHERE ("views" > $2)) INTERSECT SELECT "id" FROM "posts" WHERE ("views" > $3)',
          [1, 2, 3],
        ],
        mysql: [
          "(SELECT `id` FROM `users` WHERE (`age` > ?) UNION SELECT `id` FROM `posts` WHERE (`views` > ?)) INTERSECT SELECT `id` FROM `posts` WHERE (`views` > ?)",
          [1, 2, 3],
        ],
        sqlite: [
          'SELECT * FROM (SELECT "id" FROM "users" WHERE ("age" > ?) UNION SELECT "id" FROM "posts" WHERE ("views" > ?)) INTERSECT SELECT "id" FROM "posts" WHERE ("views" > ?)',
          [1, 2, 3],
        ],
        mssql: [
          "(SELECT [id] FROM [users] WHERE ([age] > @p0) UNION SELECT [id] FROM [posts] WHERE ([views] > @p1)) INTERSECT SELECT [id] FROM [posts] WHERE ([views] > @p2)",
          [1, 2, 3],
        ],
      },
    )
  })

  it("holds the compound as a left-deep tree", () => {
    const ast = users(roots.pg).union(posts(roots.pg)).intersect(posts(roots.pg)).build()
    expect(ast.setOp?.op).toBe("INTERSECT")
    expect(ast.setOp?.left?.op).toBe("UNION")
    expect(ast.setOp?.left?.left).toBeUndefined()
    expect(ast.setOp?.query.setOp).toBeUndefined()
    const grouped = users(roots.pg)
      .except(posts(roots.pg).union(posts(roots.pg)))
      .build()
    expect(grouped.setOp?.left).toBeUndefined()
    expect(grouped.setOp?.query.setOp?.op).toBe("UNION")
  })

  it("prints a paginated operand as a derived table on SQLite", () => {
    expectSql((q) => users(q).union(posts(q).orderBy("id").limit(1)), {
      pg: [
        'SELECT "id" FROM "users" UNION (SELECT "id" FROM "posts" ORDER BY "id" ASC LIMIT $1)',
        [1],
      ],
      mysql: [
        "SELECT `id` FROM `users` UNION (SELECT `id` FROM `posts` ORDER BY `id` ASC LIMIT ?)",
        [1],
      ],
      sqlite: [
        'SELECT "id" FROM "users" UNION SELECT * FROM (SELECT "id" FROM "posts" ORDER BY "id" ASC LIMIT ?)',
        [1],
      ],
      mssql: [
        "SELECT [id] FROM [users] UNION (SELECT TOP (@p0) [id] FROM [posts] ORDER BY [id] ASC)",
        [1],
      ],
    })
  })

  it("refuses an ORDER BY in an operand on SQL Server unless it has TOP or OFFSET", () => {
    expect(() => users(roots.mssql).union(posts(roots.mssql).orderBy("id")).toSQL()).toThrow(
      UnsupportedDialectFeatureError,
    )
    expect(() => users(roots.mssql).union(posts(roots.mssql).orderBy("id")).toSQL()).toThrow(
      "ORDER BY in a set-operation operand",
    )
    expect(() =>
      users(roots.mssql).union(posts(roots.mssql).orderBy("id").limit(2)).toSQL(),
    ).not.toThrow()
  })
})

describe("a set-operation operand with its own WITH", () => {
  it("prints one WITH in front and the operand without it", () => {
    expectSql(
      (q) =>
        users(q).union(
          q.with("x", q.selectFrom("posts").select("id")).selectFrom("x").select("id"),
        ),
      {
        pg: [
          'WITH "x" AS (SELECT "id" FROM "posts") SELECT "id" FROM "users" UNION SELECT "id" FROM "x"',
        ],
        mysql: [
          "WITH `x` AS (SELECT `id` FROM `posts`) SELECT `id` FROM `users` UNION SELECT `id` FROM `x`",
        ],
        sqlite: [
          'WITH "x" AS (SELECT "id" FROM "posts") SELECT "id" FROM "users" UNION SELECT "id" FROM "x"',
        ],
        mssql: [
          "WITH [x] AS (SELECT [id] FROM [posts]) SELECT [id] FROM [users] UNION SELECT [id] FROM [x]",
        ],
      },
    )
  })

  it("merges a name both operands define identically", () => {
    const withX = (q: (typeof roots)["pg"]) =>
      q.with("x", q.selectFrom("posts").select("id")).selectFrom("x").select("id")
    expect(withX(roots.pg).union(withX(roots.pg)).toSQL().sql).toBe(
      'WITH "x" AS (SELECT "id" FROM "posts") SELECT "id" FROM "x" UNION SELECT "id" FROM "x"',
    )
  })

  it("refuses a hoisted name that would shadow a table another operand reads", () => {
    const withPosts = (q: (typeof roots)["pg"]) =>
      q.with("posts", q.selectFrom("users").select("id")).selectFrom("posts").select("id")
    for (const name of ["pg", "mssql"] as const) {
      const q = roots[name]
      const compound = posts(q).union(withPosts(q))
      expect(() => compound.toSQL()).toThrow(SumakError)
      expect(() => compound.toSQL()).toThrow(
        'the CTE "posts" of operand 2 would shadow table "posts" read by operand 1; rename the CTE',
      )
    }
    const safe = (q: (typeof roots)["pg"]) =>
      posts(q).union(q.with("x", q.selectFrom("users").select("id")).selectFrom("x").select("id"))
    expect(safe(roots.pg).toSQL().sql).toBe(
      'WITH "x" AS (SELECT "id" FROM "users") SELECT "id" FROM "posts" UNION SELECT "id" FROM "x"',
    )
    expect(safe(roots.mssql).toSQL().sql).toBe(
      "WITH [x] AS (SELECT [id] FROM [users]) SELECT [id] FROM [posts] UNION SELECT [id] FROM [x]",
    )
  })

  it("throws a SumakError naming both operands when the bodies differ", () => {
    const q = roots.pg
    const first = q.with("x", q.selectFrom("posts").select("id")).selectFrom("x").select("id")
    const second = q.with("x", q.selectFrom("users").select("id")).selectFrom("x").select("id")
    const compound = first.union(second)
    expect(() => compound.toSQL()).toThrow(SumakError)
    expect(() => compound.toSQL()).toThrow(
      'The WITH name "x" is defined with different queries by operand 1 and operand 2',
    )
  })

  it("takes two bodies that differ only in a label or a cross-tenant reason as one", () => {
    const operand = (name: string, reason: string) =>
      roots.pg
        .with("x", roots.pg.selectFrom("users").select("id").label(name).crossTenant({ reason }))
        .selectFrom("x")
        .select("id")
    const sql =
      'WITH "x" AS (SELECT "id" FROM "users") SELECT "id" FROM "x" UNION SELECT "id" FROM "x"'
    expect(operand("a", "r").union(operand("b", "r")).toSQL().sql).toBe(sql)
    expect(operand("a", "r").union(operand("a", "s")).toSQL().sql).toBe(sql)
  })
})

describe("INTERSECT ALL and EXCEPT ALL", () => {
  it("are features of pg and mysql only", () => {
    expect(FEATURES.INTERSECT_ALL.dialects).toEqual(["pg", "mysql"])
    expect(FEATURES.EXCEPT_ALL.dialects).toEqual(["pg", "mysql"])
  })

  it("print on pg and mysql", () => {
    expectSql((q) => users(q).intersectAll(posts(q)).exceptAll(posts(q)), {
      pg: [
        '(SELECT "id" FROM "users" INTERSECT ALL SELECT "id" FROM "posts") EXCEPT ALL SELECT "id" FROM "posts"',
      ],
      mysql: [
        "(SELECT `id` FROM `users` INTERSECT ALL SELECT `id` FROM `posts`) EXCEPT ALL SELECT `id` FROM `posts`",
      ],
      sqlite: { throws: "INTERSECT ALL is not supported in sqlite" },
      mssql: { throws: "INTERSECT ALL is not supported in mssql" },
    })
  })

  it("a hand-built AST throws on the dialects without them", () => {
    const intersect: SelectNode = {
      ...node("a"),
      setOp: { op: "INTERSECT ALL", query: node("b") },
    }
    const except: SelectNode = { ...node("a"), setOp: { op: "EXCEPT ALL", query: node("b") } }
    expect(() => new SqlitePrinter().print(intersect)).toThrow(
      "INTERSECT ALL is not supported in sqlite",
    )
    expect(() => new MssqlPrinter().print(except)).toThrow("EXCEPT ALL is not supported in mssql")
  })

  it("do not type-check on sqlite and mssql", () => {
    const schema = defineSchema({ tables: { a: { id: serial().primaryKey() } } })
    const lite = sumak({ dialect: sqliteDialect(), schema })
    const sql = sumak({ dialect: mssqlDialect(), schema })
    const pg = sumak({ dialect: pgDialect(), schema })
    expect(() =>
      // @ts-expect-error INTERSECT ALL is not available on sqlite
      lite.selectFrom("a").select("id").intersectAll(lite.selectFrom("a").select("id")),
    ).not.toThrow()
    expect(() =>
      // @ts-expect-error EXCEPT ALL is not available on mssql
      sql.selectFrom("a").select("id").exceptAll(sql.selectFrom("a").select("id")),
    ).not.toThrow()
    expect(() =>
      pg.selectFrom("a").select("id").intersectAll(pg.selectFrom("a").select("id")),
    ).not.toThrow()
  })
})

describe("SELECT … UNION: ORDER BY / LIMIT / OFFSET emitted after the set-op", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
    }),
  })

  it("UNION with outer ORDER BY places ORDER BY after the second SELECT", () => {
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    const r = q1.orderBy("id").union(q2).toSQL()
    const orderIdx = r.sql.indexOf("ORDER BY")
    const unionIdx = r.sql.indexOf("UNION")
    expect(unionIdx).toBeGreaterThan(-1)
    expect(orderIdx).toBeGreaterThan(-1)
    expect(orderIdx).toBeGreaterThan(unionIdx) // ORDER BY AFTER UNION
  })

  it("UNION without outer ORDER BY — no trailing ORDER BY emitted", () => {
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    const r = q1.union(q2).toSQL()
    expect(r.sql).not.toContain("ORDER BY")
  })

  it("three-way UNION chain emits two UNIONs, no orphan ORDER BY", () => {
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    const q3 = db.selectFrom("users").select("id")
    const r = q1.union(q2).union(q3).toSQL()
    const unions = (r.sql.match(/UNION/g) ?? []).length
    expect(unions).toBe(2)
  })

  it("UNION + outer LIMIT emits LIMIT after the second SELECT", () => {
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    const r = q1.limit(10).union(q2).toSQL()
    const limitIdx = r.sql.indexOf("LIMIT")
    const unionIdx = r.sql.indexOf("UNION")
    expect(limitIdx).toBeGreaterThan(unionIdx)
  })
})

describe("MSSQL setOp ordering: UNION precedes ORDER BY + OFFSET/FETCH", () => {
  it("SELECT ... UNION ... ORDER BY ... OFFSET/FETCH emits in valid order", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    const r = q1.orderBy("id").offset(0).limit(10).union(q2).toSQL()
    const unionIdx = r.sql.indexOf("UNION")
    const orderIdx = r.sql.indexOf("ORDER BY")
    const offsetIdx = r.sql.indexOf("OFFSET")
    const fetchIdx = r.sql.indexOf("FETCH NEXT")
    expect(unionIdx).toBeGreaterThan(-1)
    // Order: UNION → ORDER BY → OFFSET → FETCH NEXT
    expect(unionIdx).toBeLessThan(orderIdx)
    expect(orderIdx).toBeLessThan(offsetIdx)
    expect(offsetIdx).toBeLessThan(fetchIdx)
  })
})

describe("3-way union chain still works after the MSSQL setOp reorder", () => {
  it("q1.union(q2).union(q3) emits two UNIONs on MSSQL", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    const q3 = db.selectFrom("users").select("id")
    const r = q1.union(q2).union(q3).toSQL()
    const unions = (r.sql.match(/UNION/g) ?? []).length
    expect(unions).toBe(2)
  })

  it("MSSQL limit + UNION — emits FETCH NEXT (not TOP), TOP would bind only to left arm", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    // limit-only (no offset) + UNION — must NOT emit `TOP N`.
    const r = q1.orderBy("id").limit(10).union(q2).toSQL()
    expect(r.sql).not.toContain("TOP ")
    expect(r.sql).toContain("FETCH NEXT")
    expect(r.sql).toContain("OFFSET")
  })

  it("MSSQL limit without UNION still uses TOP", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey() } } }),
    })
    const r = db.selectFrom("users").select("id").limit(10).toSQL()
    expect(r.sql).toContain("TOP ")
  })
})

describe("UNION inner SELECT with pagination is parenthesized", () => {
  it("inner SELECT with orderBy + limit gets parens", () => {
    const inner = {
      ...selectNode("posts"),
      orderBy: [{ expr: { type: "column_ref" as const, column: "id" }, direction: "ASC" as const }],
      limit: { type: "literal" as const, value: 5 },
    }
    const q = {
      ...selectNode("posts"),
      setOp: { op: "UNION" as const, query: inner },
      orderBy: [
        { expr: { type: "column_ref" as const, column: "id" }, direction: "DESC" as const },
      ],
      limit: { type: "literal" as const, value: 10 },
    }
    const r = new PgPrinter().print(q)
    // Inner must be wrapped in parens; outer ORDER BY / LIMIT at end.
    expect(r.sql).toMatch(
      /UNION \(SELECT .* ORDER BY "id" ASC LIMIT \$1\) ORDER BY "id" DESC LIMIT \$2/,
    )
    expect(r.params).toEqual([5, 10])
  })

  it("inner SELECT without pagination stays unwrapped", () => {
    const q = {
      ...selectNode("posts"),
      setOp: { op: "UNION" as const, query: selectNode("posts") },
      orderBy: [
        { expr: { type: "column_ref" as const, column: "id" }, direction: "DESC" as const },
      ],
    }
    const r = new PgPrinter().print(q)
    expect(r.sql).toContain("UNION SELECT")
    expect(r.sql).not.toContain("UNION (")
  })

  it("MSSQL also wraps inner UNION arm with pagination in parens", async () => {
    const { MssqlPrinter } = await import("../../src/printer/mssql.ts")
    const inner = {
      ...selectNode("posts"),
      orderBy: [{ expr: { type: "column_ref" as const, column: "id" }, direction: "ASC" as const }],
      limit: { type: "literal" as const, value: 5 },
    }
    const q = {
      ...selectNode("posts"),
      setOp: { op: "UNION" as const, query: inner },
      orderBy: [
        { expr: { type: "column_ref" as const, column: "id" }, direction: "DESC" as const },
      ],
    }
    const r = new MssqlPrinter().print(q)
    expect(r.sql).toMatch(/UNION \(SELECT .* ORDER BY \[id\] ASC.*\) ORDER BY \[id\] DESC/)
  })

  it("MSSQL refuses an ordered UNION arm without TOP or OFFSET", async () => {
    const { MssqlPrinter } = await import("../../src/printer/mssql.ts")
    const inner = {
      ...selectNode("posts"),
      orderBy: [{ expr: { type: "column_ref" as const, column: "id" }, direction: "ASC" as const }],
    }
    const q = { ...selectNode("posts"), setOp: { op: "UNION" as const, query: inner } }
    expect(() => new MssqlPrinter().print(q)).toThrow(/ORDER BY in a set-operation operand/)
  })
})
