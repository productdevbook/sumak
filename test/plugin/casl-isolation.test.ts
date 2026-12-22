import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { param } from "../../src/ast/expression.ts"
import { createSelectNode, QueryFlags } from "../../src/ast/nodes.ts"
import type {
  ASTNode,
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  JoinNode,
  MergeNode,
  SelectNode,
  TableRefNode,
  UpdateNode,
} from "../../src/ast/nodes.ts"
import { ForbiddenByCaslError } from "../../src/casl/where.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { RowScopeError } from "../../src/errors.ts"
import { caslAuthz } from "../../src/plugin/casl.ts"
import { PluginManager } from "../../src/plugin/plugin-manager.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import {
  createDeleteNode,
  createInsertNode,
  createMergeNode,
  createUpdateNode,
} from "../helpers/nodes.ts"

const dialects = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: sqliteDialect,
  mssql: mssqlDialect,
}

const tables = {
  plans: { id: serial().primaryKey(), name: text() },
  posts: { id: serial().primaryKey(), title: text(), authorId: integer(), published: integer() },
  comments: { id: serial().primaryKey(), postId: integer(), userId: integer(), body: text() },
}

// Each action gets its own condition, so the parameter in the SQL names the
// action that was consulted: read 1 / 11, update 2 / 12, delete 3 / 13.
function abilityFor(subjects: string[], extra?: (b: AbilityBuilder<any>) => void) {
  const b = new AbilityBuilder(createMongoAbility)
  if (subjects.includes("Post")) {
    b.can("read", "Post", { authorId: 1 })
    b.can("update", "Post", { authorId: 2 })
    b.can("delete", "Post", { authorId: 3 })
  }
  if (subjects.includes("Comment")) {
    b.can("read", "Comment", { userId: 11 })
    b.can("update", "Comment", { userId: 12 })
    b.can("delete", "Comment", { userId: 13 })
  }
  extra?.(b)
  return b.build()
}

interface Opts {
  onForbidden?: "throw" | "empty"
  subjects?: string[]
  extra?: (b: AbilityBuilder<any>) => void
}

function run(dialect: keyof typeof dialects, node: ASTNode, opts: Opts = {}) {
  const db = sumak({
    dialect: dialects[dialect](),
    plugins: [
      caslAuthz({
        ability: abilityFor(opts.subjects ?? ["Post", "Comment"], opts.extra),
        subjects: { posts: "Post", comments: "Comment" },
        onForbidden: opts.onForbidden,
      }),
    ],
    schema: defineSchema({ tables: tables }),
  })
  return db.compile(node)
}

const t = (name: string, alias?: string): TableRefNode => ({ type: "table_ref", name, alias })
const c = (column: string, table?: string): ColumnRefNode => ({
  type: "column_ref",
  column,
  table,
})
const bin = (op: string, left: ExpressionNode, right: ExpressionNode): ExpressionNode => ({
  type: "binary_op",
  op,
  left,
  right,
})
const sel = (from: SelectNode["from"], extra: Partial<SelectNode> = {}): SelectNode => ({
  ...createSelectNode(),
  columns: [{ type: "star" }],
  from,
  ...extra,
})
const join = (
  joinType: JoinNode["joinType"],
  table: JoinNode["table"],
  on?: ExpressionNode,
  extra: Partial<JoinNode> = {},
): JoinNode => ({ type: "join", joinType, table, on, ...extra })
const eqCols = (a: ColumnRefNode, b: ColumnRefNode) => bin("=", a, b)
const sub = (query: SelectNode, alias?: string) => ({ type: "subquery" as const, query, alias })
const upd = (table: TableRefNode, extra: Partial<UpdateNode> = {}): UpdateNode => ({
  ...createUpdateNode(table),
  set: [{ column: "total", value: param(0, 5) }],
  allRows: true,
  ...extra,
})
const del = (table: TableRefNode, extra: Partial<DeleteNode> = {}): DeleteNode => ({
  ...createDeleteNode(table),
  allRows: true,
  ...extra,
})
const ins = (table: TableRefNode, extra: Partial<InsertNode> = {}): InsertNode => ({
  ...createInsertNode(table),
  ...extra,
})
const merge = (
  target: TableRefNode,
  source: TableRefNode | ReturnType<typeof sub>,
  whens: MergeNode["whens"],
): MergeNode => ({
  ...createMergeNode(target, source, "s", eqCols(c("id", target.name), c("id", "s"))),
  whens,
})

describe("SELECT: every table in FROM and JOIN gets its read predicate", () => {
  it("a lone FROM keeps the unqualified predicate", () => {
    const q = run("pg", sel(t("posts")))
    expect(q.sql).toBe('SELECT * FROM "posts" WHERE ("authorId" = $1)')
    expect(q.params).toEqual([1])
  })

  it("unlisted FROM with a listed INNER JOIN", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        joins: [join("INNER", t("posts"), eqCols(c("id", "plans"), c("id", "posts")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" INNER JOIN "posts" ON (("plans"."id" = "posts"."id") AND ("posts"."authorId" = $1))',
    )
    expect(q.params).toEqual([1])
  })

  it("two listed tables are qualified", () => {
    const q = run(
      "pg",
      sel(t("posts"), {
        joins: [join("INNER", t("comments"), eqCols(c("postId", "comments"), c("id", "posts")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "posts" INNER JOIN "comments" ON (("comments"."postId" = "posts"."id") AND ("comments"."userId" = $1)) WHERE ("posts"."authorId" = $2)',
    )
    expect(q.params).toEqual([11, 1])
  })

  it("a compound predicate is qualified throughout", () => {
    const q = run(
      "pg",
      sel(t("posts"), {
        joins: [join("LEFT", t("comments"), eqCols(c("postId", "comments"), c("id", "posts")))],
      }),
      { extra: (b) => b.can("read", "Post", { published: 1 }) },
    )
    expect(q.sql).toBe(
      'SELECT * FROM "posts" LEFT JOIN "comments" ON (("comments"."postId" = "posts"."id") AND ("comments"."userId" = $1)) WHERE (("posts"."published" = $2) OR ("posts"."authorId" = $3))',
    )
    expect(q.params).toEqual([11, 1, 1])
  })

  it("no FROM with a listed JOIN", () => {
    const q = run(
      "pg",
      sel(undefined, { joins: [join("INNER", t("posts"), eqCols(c("a"), c("b")))] }),
    )
    expect(q.sql).toBe('SELECT * INNER JOIN "posts" ON (("a" = "b") AND ("posts"."authorId" = $1))')
    expect(q.params).toEqual([1])
  })

  it("FROM a subquery with a listed JOIN", () => {
    const q = run(
      "pg",
      sel(sub(sel(t("plans"), { limit: param(0, 5) }), "p"), {
        joins: [join("INNER", t("posts"), eqCols(c("id", "p"), c("id", "posts")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM (SELECT * FROM "plans" LIMIT $1) AS "p" INNER JOIN "posts" ON (("p"."id" = "posts"."id") AND ("posts"."authorId" = $2))',
    )
    expect(q.params).toEqual([5, 1])
  })

  it("CTE body and subqueries", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        ctes: [{ name: "x", recursive: false, query: sel(t("posts")) }],
        where: { type: "exists", negated: false, query: sel(t("comments")) },
      }),
    )
    expect(q.sql).toBe(
      'WITH "x" AS (SELECT * FROM "posts" WHERE ("authorId" = $1)) SELECT * FROM "plans" WHERE (EXISTS (SELECT * FROM "comments" WHERE ("userId" = $2)))',
    )
    expect(q.params).toEqual([1, 11])
  })
})

describe("SELECT: outer joins use a derived table", () => {
  it("RIGHT JOIN of a listed table", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        joins: [join("RIGHT", t("posts"), eqCols(c("id", "plans"), c("id", "posts")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" RIGHT JOIN (SELECT * FROM "posts" WHERE ("posts"."authorId" = $1)) AS "posts" ON ("plans"."id" = "posts"."id")',
    )
    expect(q.params).toEqual([1])
  })

  it("listed FROM before a RIGHT JOIN", () => {
    const q = run(
      "pg",
      sel(t("posts"), {
        joins: [join("RIGHT", t("plans"), eqCols(c("id", "plans"), c("id", "posts")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM (SELECT * FROM "posts" WHERE ("posts"."authorId" = $1)) AS "posts" RIGHT JOIN "plans" ON ("plans"."id" = "posts"."id")',
    )
    expect(q.params).toEqual([1])
  })

  it("FULL JOIN filters both sides", () => {
    const q = run(
      "pg",
      sel(t("posts"), {
        joins: [join("FULL", t("comments"), eqCols(c("postId", "comments"), c("id", "posts")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM (SELECT * FROM "posts" WHERE ("posts"."authorId" = $1)) AS "posts" FULL JOIN (SELECT * FROM "comments" WHERE ("comments"."userId" = $2)) AS "comments" ON ("comments"."postId" = "posts"."id")',
    )
    expect(q.params).toEqual([1, 11])
  })

  it("CROSS JOIN takes a derived table", () => {
    const q = run("pg", sel(t("plans"), { joins: [join("CROSS", t("posts"))] }))
    expect(q.sql).toBe(
      'SELECT * FROM "plans" CROSS JOIN (SELECT * FROM "posts" WHERE ("posts"."authorId" = $1)) AS "posts"',
    )
    expect(q.params).toEqual([1])
  })
})

describe("forbidden tables", () => {
  it("a joined table the ability cannot read throws", () => {
    expect(() =>
      run(
        "pg",
        sel(t("posts"), {
          joins: [join("INNER", t("comments"), eqCols(c("postId", "comments"), c("id", "posts")))],
        }),
        { subjects: ["Post"] },
      ),
    ).toThrow(ForbiddenByCaslError)
  })

  it("onForbidden: empty turns a forbidden JOIN into FALSE", () => {
    const q = run(
      "pg",
      sel(t("posts"), {
        joins: [join("LEFT", t("comments"), eqCols(c("postId", "comments"), c("id", "posts")))],
      }),
      { onForbidden: "empty", subjects: ["Post"] },
    )
    expect(q.sql).toBe(
      'SELECT * FROM "posts" LEFT JOIN "comments" ON (("comments"."postId" = "posts"."id") AND FALSE) WHERE ("posts"."authorId" = $1)',
    )
    expect(q.params).toEqual([1])
  })

  it("onForbidden: empty empties a forbidden RIGHT JOIN table", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        joins: [join("RIGHT", t("comments"), eqCols(c("postId", "comments"), c("id", "plans")))],
      }),
      { onForbidden: "empty", subjects: ["Post"] },
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" RIGHT JOIN (SELECT * FROM "comments" WHERE FALSE) AS "comments" ON ("comments"."postId" = "plans"."id")',
    )
    expect(q.params).toEqual([])
  })

  it("a forbidden UPDATE ... FROM table throws", () => {
    expect(() =>
      run(
        "pg",
        upd(t("posts"), {
          from: t("comments"),
          where: eqCols(c("id", "posts"), c("postId", "comments")),
        }),
        { subjects: ["Post"] },
      ),
    ).toThrow(ForbiddenByCaslError)
  })
})

describe("UPDATE and DELETE with other tables", () => {
  it("UPDATE: the target uses update, a FROM table uses read", () => {
    const q = run(
      "pg",
      upd(t("posts"), {
        from: t("comments"),
        where: eqCols(c("id", "posts"), c("postId", "comments")),
      }),
    )
    expect(q.sql).toBe(
      'UPDATE "posts" SET "total" = $1 FROM "comments" WHERE ((("posts"."id" = "comments"."postId") AND ("posts"."authorId" = $2)) AND ("comments"."userId" = $3))',
    )
    expect(q.params).toEqual([5, 2, 11])
  })

  it("UPDATE of an unlisted table FROM a listed one", () => {
    const q = run(
      "pg",
      upd(t("plans"), { from: t("posts"), where: eqCols(c("id", "plans"), c("id", "posts")) }),
    )
    expect(q.sql).toBe(
      'UPDATE "plans" SET "total" = $1 FROM "posts" WHERE (("plans"."id" = "posts"."id") AND ("posts"."authorId" = $2))',
    )
    expect(q.params).toEqual([5, 1])
  })

  it("UPDATE ... JOIN (MySQL)", () => {
    const q = run(
      "mysql",
      upd(t("posts"), {
        joins: [join("INNER", t("comments"), eqCols(c("postId", "comments"), c("id", "posts")))],
      }),
    )
    expect(q.sql).toBe(
      "UPDATE `posts` INNER JOIN `comments` ON ((`comments`.`postId` = `posts`.`id`) AND (`comments`.`userId` = ?)) SET `posts`.`total` = ? WHERE (`posts`.`authorId` = ?)",
    )
    expect(q.params).toEqual([11, 5, 2])
  })

  it("UPDATE ... RIGHT JOIN derives the joined table (MySQL)", () => {
    const q = run(
      "mysql",
      upd(t("plans"), {
        joins: [join("RIGHT", t("posts"), eqCols(c("id", "plans"), c("id", "posts")))],
      }),
    )
    expect(q.sql).toBe(
      "UPDATE `plans` RIGHT JOIN (SELECT * FROM `posts` WHERE (`posts`.`authorId` = ?)) AS `posts` ON (`plans`.`id` = `posts`.`id`) SET `plans`.`total` = ?",
    )
    expect(q.params).toEqual([1, 5])
  })

  it("UPDATE ... FROM before a RIGHT JOIN throws", () => {
    expect(() =>
      run(
        "pg",
        upd(t("plans"), {
          from: t("posts"),
          joins: [join("RIGHT", t("comments"), eqCols(c("postId", "comments"), c("id", "posts")))],
        }),
      ),
    ).toThrow(RowScopeError)
  })

  it("DELETE: the target uses delete, a USING table uses read", () => {
    const q = run(
      "pg",
      del(t("posts"), {
        using: t("comments"),
        where: eqCols(c("id", "posts"), c("postId", "comments")),
      }),
    )
    expect(q.sql).toBe(
      'DELETE FROM "posts" USING "comments" WHERE ((("posts"."id" = "comments"."postId") AND ("posts"."authorId" = $1)) AND ("comments"."userId" = $2))',
    )
    expect(q.params).toEqual([3, 11])
  })

  it("DELETE ... JOIN (MySQL)", () => {
    const q = run(
      "mysql",
      del(t("posts"), {
        joins: [join("INNER", t("comments"), eqCols(c("postId", "comments"), c("id", "posts")))],
      }),
    )
    expect(q.sql).toBe(
      "DELETE `posts` FROM `posts` INNER JOIN `comments` ON ((`comments`.`postId` = `posts`.`id`) AND (`comments`.`userId` = ?)) WHERE (`posts`.`authorId` = ?)",
    )
    expect(q.params).toEqual([11, 3])
  })

  it("a single-table UPDATE keeps the unqualified predicate", () => {
    const q = run("pg", upd(t("posts"), { where: bin("=", c("id"), param(0, 7)) }))
    expect(q.sql).toBe('UPDATE "posts" SET "total" = $1 WHERE (("id" = $2) AND ("authorId" = $3))')
    expect(q.params).toEqual([5, 7, 2])
  })
})

describe("upserts", () => {
  it("DO UPDATE is authorised as an update (PG)", () => {
    const q = run(
      "pg",
      ins(t("posts"), {
        columns: ["id", "title"],
        values: [[param(0, 1), param(0, "a")]],
        onConflict: {
          columns: ["id"],
          action: { set: [{ column: "title", value: param(0, "b") }] },
        },
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "posts" ("id", "title") VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "title" = $3 WHERE ("posts"."authorId" = $4)',
    )
    expect(q.params).toEqual([1, "a", "b", 2])
  })

  it("DO UPDATE is authorised as an update (SQLite)", () => {
    const q = run(
      "sqlite",
      ins(t("posts"), {
        columns: ["id", "title"],
        values: [[param(0, 1), param(0, "a")]],
        onConflict: {
          columns: ["id"],
          action: { set: [{ column: "title", value: param(0, "b") }] },
        },
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "posts" ("id", "title") VALUES (?, ?) ON CONFLICT ("id") DO UPDATE SET "title" = ? WHERE ("posts"."authorId" = ?)',
    )
    expect(q.params).toEqual([1, "a", "b", 2])
  })

  it("the guard is ANDed with an existing WHERE and uses the alias", () => {
    const q = run(
      "pg",
      ins(t("posts", "p"), {
        columns: ["id"],
        values: [[param(0, 1)]],
        onConflict: {
          columns: ["id"],
          action: { set: [{ column: "title", value: param(0, "b") }] },
          where: bin(">", c("id", "posts"), param(0, 0)),
        },
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "posts" AS "p" ("id") VALUES ($1) ON CONFLICT ("id") DO UPDATE SET "title" = $2 WHERE (("posts"."id" > $3) AND ("p"."authorId" = $4))',
    )
    expect(q.params).toEqual([1, "b", 0, 2])
  })

  it("DO NOTHING is untouched", () => {
    const q = run(
      "pg",
      ins(t("posts"), {
        columns: ["id"],
        values: [[param(0, 1)]],
        onConflict: { columns: ["id"], action: "nothing" },
      }),
    )
    expect(q.sql).toBe('INSERT INTO "posts" ("id") VALUES ($1) ON CONFLICT ("id") DO NOTHING')
    expect(q.params).toEqual([1])
  })

  it("ON DUPLICATE KEY UPDATE assigns only rows the ability may update (MySQL)", () => {
    const q = run(
      "mysql",
      ins(t("posts"), {
        columns: ["id", "title"],
        values: [[param(0, 1), param(0, "a")]],
        onDuplicateKeyUpdate: [{ column: "title", value: param(0, "b") }],
      }),
    )
    expect(q.sql).toBe(
      "INSERT INTO `posts` (`id`, `title`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `title` = CASE WHEN (`authorId` = ?) THEN ? ELSE `title` END",
    )
    expect(q.params).toEqual([1, "a", 2, "b"])
  })

  it("ON DUPLICATE KEY UPDATE assigns a column the rule reads only as the last one (MySQL)", () => {
    const upsert = (columns: string[]) =>
      ins(t("posts"), {
        columns: ["id"],
        values: [[param(0, 1)]],
        onDuplicateKeyUpdate: columns.map((column) => ({ column, value: param(0, 5) })),
      })
    expect(() => run("mysql", upsert(["authorId", "title"]))).toThrow(
      new RowScopeError({
        plugin: "caslAuthz",
        table: "posts",
        reason:
          "the update rule reads authorId, and MySQL would check the assignments after it against the new value; assign authorId last",
      }),
    )
    expect(run("mysql", upsert(["title", "authorId"])).sql).toBe(
      "INSERT INTO `posts` (`id`) VALUES (?) ON DUPLICATE KEY UPDATE `title` = CASE WHEN (`authorId` = ?) THEN ? ELSE `title` END, `authorId` = CASE WHEN (`authorId` = ?) THEN ? ELSE `authorId` END",
    )
  })

  it("INSERT OR REPLACE into a listed table throws (SQLite)", () => {
    const replace = (table: string) =>
      ins(t(table), {
        insertMode: "INSERT OR REPLACE",
        columns: ["id"],
        values: [[param(0, 1)]],
      })
    expect(() => run("sqlite", replace("posts"))).toThrow(
      new RowScopeError({
        plugin: "caslAuthz",
        table: "posts",
        reason: "INSERT OR REPLACE deletes the conflicting row without checking the delete rule",
      }),
    )
    expect(run("sqlite", replace("plans")).sql).toBe(
      'INSERT OR REPLACE INTO "plans" ("id") VALUES (?)',
    )
  })

  it("a forbidden DO UPDATE throws", () => {
    expect(() =>
      run(
        "pg",
        ins(t("posts"), {
          columns: ["id"],
          values: [[param(0, 1)]],
          onConflict: {
            columns: ["id"],
            action: { set: [{ column: "title", value: param(0, "b") }] },
          },
        }),
        { subjects: ["Comment"] },
      ),
    ).toThrow(ForbiddenByCaslError)
  })
})

describe("INSERT", () => {
  it("a plain INSERT is untouched, as documented", () => {
    const q = run(
      "pg",
      ins(t("posts"), { columns: ["id", "title"], values: [[param(0, 1), param(0, "a")]] }),
    )
    expect(q.sql).toBe('INSERT INTO "posts" ("id", "title") VALUES ($1, $2)')
    expect(q.params).toEqual([1, "a"])
  })

  it("INSERT ... SELECT reads its source with the read action", () => {
    const q = run(
      "pg",
      ins(t("plans"), { columns: ["id"], source: sel(t("posts"), { columns: [c("id")] }) }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "plans" ("id") SELECT "id" FROM "posts" WHERE ("authorId" = $1)',
    )
    expect(q.params).toEqual([1])
  })
})

describe("MERGE", () => {
  it("a listed source is derived with the read action", () => {
    const q = run("pg", merge(t("plans"), t("posts"), [{ type: "matched", action: "delete" }]))
    expect(q.sql).toBe(
      'MERGE INTO "plans" USING (SELECT * FROM "posts" WHERE ("posts"."authorId" = $1)) AS "s" ON ("plans"."id" = "s"."id") WHEN MATCHED THEN DELETE',
    )
    expect(q.params).toEqual([1])
  })

  it("matched update uses update, matched delete uses delete", () => {
    const q = run(
      "pg",
      merge(t("posts"), t("plans"), [
        {
          type: "matched",
          condition: bin(">", c("id", "s"), param(0, 0)),
          action: "update",
          set: [{ column: "title", value: c("name", "s") }],
        },
        { type: "matched", action: "delete" },
      ]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "posts" USING "plans" AS "s" ON ("posts"."id" = "s"."id") WHEN MATCHED AND (("s"."id" > $1) AND ("posts"."authorId" = $2)) THEN UPDATE SET "title" = "s"."name" WHEN MATCHED AND ("posts"."authorId" = $3) THEN DELETE',
    )
    expect(q.params).toEqual([0, 2, 3])
  })

  it("NOT MATCHED BY SOURCE branches use update and delete", () => {
    const q = run(
      "pg",
      merge(t("posts"), t("plans"), [
        {
          type: "not_matched_by_source",
          action: "update",
          set: [{ column: "title", value: param(0, "x") }],
        },
        { type: "not_matched_by_source", action: "delete" },
      ]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "posts" USING "plans" AS "s" ON ("posts"."id" = "s"."id") WHEN NOT MATCHED BY SOURCE AND ("posts"."authorId" = $1) THEN UPDATE SET "title" = $2 WHEN NOT MATCHED BY SOURCE AND ("posts"."authorId" = $3) THEN DELETE',
    )
    expect(q.params).toEqual([2, "x", 3])
  })

  it("WHEN NOT MATCHED INSERT is untouched", () => {
    const q = run(
      "pg",
      merge(t("posts"), t("plans"), [
        { type: "not_matched", columns: ["title"], values: [c("name", "s")] },
      ]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "posts" USING "plans" AS "s" ON ("posts"."id" = "s"."id") WHEN NOT MATCHED THEN INSERT ("title") VALUES ("s"."name")',
    )
    expect(q.params).toEqual([])
  })

  it("an aliased target is qualified by its alias", () => {
    const q = run("pg", merge(t("posts", "p"), t("plans"), [{ type: "matched", action: "delete" }]))
    expect(q.sql).toBe(
      'MERGE INTO "posts" AS "p" USING "plans" AS "s" ON ("posts"."id" = "s"."id") WHEN MATCHED AND ("p"."authorId" = $1) THEN DELETE',
    )
    expect(q.params).toEqual([3])
  })

  it("a forbidden MERGE branch throws", () => {
    expect(() =>
      run("pg", merge(t("posts"), t("plans"), [{ type: "matched", action: "delete" }]), {
        subjects: ["Comment"],
      }),
    ).toThrow(ForbiddenByCaslError)
  })
})

describe("double application", () => {
  const manager = new PluginManager([
    caslAuthz({
      ability: abilityFor(["Post", "Comment"]),
      subjects: { posts: "Post", comments: "Comment" },
    }),
  ])
  const printer = new PgPrinter()
  const shapes: Record<string, ASTNode> = {
    "RIGHT JOIN": sel(t("plans"), {
      joins: [join("RIGHT", t("posts"), eqCols(c("id", "plans"), c("id", "posts")))],
    }),
    "unlisted FROM with a listed JOIN": sel(t("plans"), {
      joins: [join("INNER", t("posts"), eqCols(c("id", "plans"), c("id", "posts")))],
    }),
    "UPDATE ... FROM": upd(t("posts"), {
      from: t("comments"),
      where: eqCols(c("id", "posts"), c("postId", "comments")),
    }),
    "DELETE ... USING": del(t("posts"), {
      using: t("comments"),
      where: eqCols(c("id", "posts"), c("postId", "comments")),
    }),
    upsert: ins(t("posts"), {
      columns: ["id"],
      values: [[param(0, 1)]],
      onConflict: { columns: ["id"], action: { set: [{ column: "title", value: param(0, "b") }] } },
    }),
    "MERGE with a listed source": merge(t("posts"), t("comments"), [
      { type: "matched", action: "delete" },
    ]),
  }

  for (const [name, node] of Object.entries(shapes)) {
    it(`${name}: a second pass changes nothing`, () => {
      const once = manager.transformNode(node)
      const twice = manager.transformNode(once)
      expect(printer.print(twice)).toEqual(printer.print(once))
    })
  }

  it("the flag is set only once every slot is handled", () => {
    const node = sel(t("plans"), {
      joins: [join("INNER", t("posts"), eqCols(c("id", "plans"), c("id", "posts")))],
    })
    const out = manager.transformNode(node) as SelectNode
    expect((out.flags ?? 0) & QueryFlags.CaslAuthzApplied).toBe(QueryFlags.CaslAuthzApplied)
    expect(out.joins[0]!.on).not.toEqual(node.joins[0]!.on)
  })
})
