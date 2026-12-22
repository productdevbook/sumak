import { describe, expect, it } from "vitest"

import type { MergeNode } from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { createMergeNode } from "../helpers/nodes.ts"
import { expectWrite, roots } from "./write-fixture.ts"

describe("MERGE SQL on every dialect", () => {
  it("matched update and not matched insert", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .update(({ s }) => ({ name: s.name }))
          .whenNotMatched()
          .insert(({ s }) => ({ name: s.name, email: s.email, age: s.age, tenant_id: 1 })),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN UPDATE SET "name" = "s"."name" WHEN NOT MATCHED THEN INSERT ("name", "email", "age", "tenant_id") VALUES ("s"."name", "s"."email", "s"."age", $1)',
          [1],
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN UPDATE SET [name] = [s].[name] WHEN NOT MATCHED THEN INSERT ([name], [email], [age], [tenant_id]) VALUES ([s].[name], [s].[email], [s].[age], @p0);",
          [1],
        ],
      },
    )
  })

  it("the source keeps its table name without an alias", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", ({ users, staging }) => staging.email.eq(users.email))
          .whenMatched()
          .delete(),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "staging" ON ("staging"."email" = "users"."email") WHEN MATCHED THEN DELETE',
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [staging] ON ([staging].[email] = [users].[email]) WHEN MATCHED THEN DELETE;",
        ],
      },
    )
  })

  it("matched delete", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .delete(),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN DELETE',
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN DELETE;",
        ],
      },
    )
  })

  it("matched with a condition", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched(({ users, s }) => s.age.gt(users.age))
          .update(({ s }) => ({ age: s.age })),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED AND ("s"."age" > "users"."age") THEN UPDATE SET "age" = "s"."age"',
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED AND ([s].[age] > [users].[age]) THEN UPDATE SET [age] = [s].[age];",
        ],
      },
    )
  })

  it("matched update with plain values", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .update({ active: false }),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN UPDATE SET "active" = $1',
          [false],
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN UPDATE SET [active] = @p0;",
          [false],
        ],
      },
    )
  })

  it("not matched with a condition", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenNotMatched(({ s }) => s.age.gte(18))
          .insert(({ s }) => ({ name: s.name, age: s.age, tenant_id: 1 })),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN NOT MATCHED AND ("s"."age" >= $1) THEN INSERT ("name", "age", "tenant_id") VALUES ("s"."name", "s"."age", $2)',
          [18, 1],
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN NOT MATCHED AND ([s].[age] >= @p0) THEN INSERT ([name], [age], [tenant_id]) VALUES ([s].[name], [s].[age], @p1);",
          [18, 1],
        ],
      },
    )
  })

  it("not matched insert with plain values", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenNotMatched()
          .insert({ name: "new", age: 1, tenant_id: 1 }),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN NOT MATCHED THEN INSERT ("name", "age", "tenant_id") VALUES ($1, $2, $3)',
          ["new", 1, 1],
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN NOT MATCHED THEN INSERT ([name], [age], [tenant_id]) VALUES (@p0, @p1, @p2);",
          ["new", 1, 1],
        ],
      },
    )
  })

  it("not matched by source delete", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenNotMatchedBySource()
          .delete(),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN NOT MATCHED BY SOURCE THEN DELETE',
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN NOT MATCHED BY SOURCE THEN DELETE;",
        ],
      },
    )
  })

  it("not matched by source update", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenNotMatchedBySource(({ users }) => users.active.eq(true))
          .update(({ users }) => ({ age: users.age.sub(1) })),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN NOT MATCHED BY SOURCE AND ("users"."active" = $1) THEN UPDATE SET "age" = ("users"."age" - $2)',
          [true, 1],
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN NOT MATCHED BY SOURCE AND ([users].[active] = @p0) THEN UPDATE SET [age] = ([users].[age] - @p1);",
          [true, 1],
        ],
      },
    )
  })

  it("a derived table as the source", () => {
    expectWrite(
      (w, q) =>
        w
          .mergeInto("users")
          .using(
            q
              .selectFrom("staging")
              .where(({ staging }) => staging.age.gt(18))
              .select("email", "name")
              .as("s"),
            ({ users, s }) => s.email.eq(users.email),
          )
          .whenMatched()
          .update(({ s }) => ({ name: s.name })),
      {
        pg: [
          'MERGE INTO "users" USING (SELECT "email", "name" FROM "staging" WHERE ("age" > $1)) AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN UPDATE SET "name" = "s"."name"',
          [18],
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING (SELECT [email], [name] FROM [staging] WHERE ([age] > @p0)) AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN UPDATE SET [name] = [s].[name];",
          [18],
        ],
      },
    )
  })

  it("returning names", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .delete()
          .returning("id"),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN DELETE RETURNING "id"',
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN DELETE OUTPUT INSERTED.[id];",
        ],
      },
    )
  })

  it("returningAll", () => {
    expectWrite(
      (w) =>
        w
          .mergeInto("users")
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .delete()
          .returningAll(),
      {
        pg: [
          'MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN DELETE RETURNING "users".*',
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN DELETE OUTPUT INSERTED.*;",
        ],
      },
    )
  })

  it("a MERGE without a WHEN clause throws", () => {
    expectWrite(
      (w) => w.mergeInto("users").using("staging", "s", ({ users, s }) => s.email.eq(users.email)),
      {
        pg: { throws: "The MERGE has no WHEN clause: add .whenMatched(), .whenNotMatched() or" },
        mysql: { throws: "The MERGE has no WHEN clause: add .whenMatched(), .whenNotMatched() or" },
        sqlite: {
          throws: "The MERGE has no WHEN clause: add .whenMatched(), .whenNotMatched() or",
        },
        mssql: { throws: "The MERGE has no WHEN clause: add .whenMatched(), .whenNotMatched() or" },
      },
    )
  })

  it("a source named like the target throws", () => {
    expectWrite((w) => w.mergeInto("users").using("users", ({ users }) => users.id.eq(1)), {
      pg: { throws: 'The MERGE source and target are both "users": give the source another ' },
      mysql: { throws: 'The MERGE source and target are both "users": give the source another ' },
      sqlite: { throws: 'The MERGE source and target are both "users": give the source another ' },
      mssql: { throws: 'The MERGE source and target are both "users": give the source another ' },
    })
  })

  it("a CTE in front", () => {
    expectWrite(
      (w, q) =>
        w
          .mergeInto("users")
          .with("c", q.selectFrom("staging").select("email"))
          .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
          .whenMatched()
          .delete(),
      {
        pg: [
          'WITH "c" AS (SELECT "email" FROM "staging") MERGE INTO "users" USING "staging" AS "s" ON ("s"."email" = "users"."email") WHEN MATCHED THEN DELETE',
        ],
        mysql: { throws: "MERGE is not supported in mysql" },
        sqlite: {
          throws: "MERGE is not supported in sqlite",
        },
        mssql: [
          "WITH [c] AS (SELECT [email] FROM [staging]) MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN DELETE;",
        ],
      },
    )
  })
})

describe("MERGE builder", () => {
  it("is immutable", () => {
    const using = roots.pg
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
    const withMatched = using.whenMatched().delete()
    expect(() => using.toSQL()).toThrow("no WHEN clause")
    expect(withMatched.toSQL().sql).toContain("WHEN MATCHED")
  })

  it("keeps the WHEN clauses in the order they were added", () => {
    const node = roots.pg
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
      .whenNotMatched()
      .insert({ name: "n", age: 1, tenant_id: 1 })
      .whenMatched()
      .delete()
      .build()
    expect(node.type).toBe("merge")
    expect(node.whens.map((w) => w.type)).toEqual(["not_matched", "matched"])
    expect(Object.isFrozen(node)).toBe(true)
  })

  it("an insert row must say which columns it fills", () => {
    expect(() =>
      roots.pg
        .mergeInto("users")
        .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
        .whenNotMatched()
        // @ts-expect-error required columns are missing
        .insert({})
        .toSQL(),
    ).toThrow("at least one column")
  })

  it("a table that is not in the clause's scope fails loudly", () => {
    expect(() =>
      roots.pg
        .mergeInto("users")
        .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
        .whenNotMatched()
        // @ts-expect-error the target row does not exist in WHEN NOT MATCHED
        .insert(({ users }) => ({ name: users.name, age: 1, tenant_id: 1 })),
    ).toThrow('"users" is not a table in scope here')
  })
})

describe("MERGE WHEN MATCHED UPDATE with empty set", () => {
  it("throws instead of emitting `UPDATE SET ` with no columns", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text().notNull() },
          staging: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
    })
    const m = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
    expect(() => m.update({})).toThrow(/at least one column/)
  })
})

describe("MERGE is rejected on MySQL and SQLite", () => {
  const makeMerge = (): MergeNode => {
    const m = createMergeNode(
      { type: "table_ref", name: "t" },
      { type: "table_ref", name: "s" },
      "s",
      { type: "literal", value: true },
    )
    m.whens.push({
      type: "matched",
      action: "update",
      set: [{ column: "x", value: { type: "literal", value: 1 } }],
    })
    return m
  }

  it("MySQL MERGE throws", () => {
    expect(() => new MysqlPrinter().print(makeMerge())).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite MERGE throws", () => {
    expect(() => new SqlitePrinter().print(makeMerge())).toThrow(UnsupportedDialectFeatureError)
  })
})
