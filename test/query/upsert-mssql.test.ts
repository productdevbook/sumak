import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { InvalidNodeError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { caslAuthz, multiTenant } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { val } from "../../src/query/expression.ts"
import { boolean, integer, serial, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    items: { id: integer().primaryKey(), n: integer(), isOpen: boolean() },
    accounts: {
      id: serial().primaryKey(),
      userEmail: varchar(100).notNull().unique(),
      orgId: integer().notNull(),
      hits: integer().notNull().defaultTo(0),
    },
    pairs: defineTable(
      "pairs",
      { a: integer().notNull(), b: integer().notNull(), n: integer() },
      { constraints: { uniques: [["a", "b"]] } },
    ),
    twins: { id: integer().primaryKey(), code: varchar(20).notNull().unique(), n: integer() },
    loose: { id: integer(), code: varchar(20).unique(), n: integer() },
    partial: defineTable(
      "partial",
      { id: integer().primaryKey(), code: varchar(20).notNull(), n: integer() },
      { indexes: [{ name: "partial_code", columns: ["code"], unique: true, where: "n > 0" }] },
    ),
    indexed: defineTable(
      "indexed",
      { code: varchar(20).notNull(), n: integer() },
      { indexes: [{ name: "indexed_code", columns: ["code"], unique: true }] },
    ),
    src: { id: integer().primaryKey(), n: integer() },
  },
})

const make = (plugins: SumakPlugin[] = []) => sumak({ dialect: mssqlDialect(), schema, plugins })
const db = make()

it("doUpdate is a MERGE under HOLDLOCK that reads excluded from the source", () => {
  const q = db
    .insertInto("items")
    .values([
      { id: 1, n: 10 },
      { id: 2, n: 20 },
    ])
    .onConflict(["id"])
    .doUpdate(({ items, excluded }) => ({ n: items.n.add(excluded.n) }))
    .toSQL()
  expect(q.sql).toBe(
    "MERGE INTO [items] WITH (HOLDLOCK) USING (VALUES (@p0, @p1), (@p2, @p3)) AS [src] ([id], [n]) ON ([items].[id] = [src].[id]) WHEN MATCHED THEN UPDATE SET [n] = ([items].[n] + [src].[n]) WHEN NOT MATCHED THEN INSERT ([id], [n]) VALUES ([src].[id], [src].[n]);",
  )
  expect(q.params).toEqual([1, 10, 2, 20])
})

it("the update condition goes in WHEN MATCHED AND, returning in OUTPUT before the semicolon", () => {
  const q = db
    .insertInto("accounts")
    .values({ userEmail: "a", orgId: 1 })
    .onConflict(["userEmail"])
    .doUpdate(
      ({ accounts }) => ({ hits: accounts.hits.add(1) }),
      ({ accounts, excluded }) => accounts.orgId.eq(excluded.orgId),
    )
    .returning("id", "hits")
    .toSQL()
  expect(q.sql).toBe(
    "MERGE INTO [accounts] WITH (HOLDLOCK) USING (VALUES (@p0, @p1)) AS [src] ([user_email], [org_id]) ON ([accounts].[user_email] = [src].[user_email]) WHEN MATCHED AND ([accounts].[org_id] = [src].[org_id]) THEN UPDATE SET [hits] = ([accounts].[hits] + @p2) WHEN NOT MATCHED THEN INSERT ([user_email], [org_id]) VALUES ([src].[user_email], [src].[org_id]) OUTPUT INSERTED.[id], INSERTED.[hits];",
  )
  expect(q.params).toEqual(["a", 1, 1])
})

it("doNothing keeps the first of several rows with one key", () => {
  const q = db
    .insertInto("items")
    .values([
      { id: 1, n: 10 },
      { id: 1, n: 11 },
    ])
    .onConflict(["id"])
    .doNothing()
    .toSQL()
  expect(q.sql).toBe(
    "MERGE INTO [items] WITH (HOLDLOCK) USING (SELECT [id], [n] FROM (SELECT [id], [n], ROW_NUMBER() OVER (PARTITION BY [id] ORDER BY [sumak_i]) AS [sumak_rn] FROM (VALUES (0, @p0, @p1), (1, @p2, @p3)) AS [sumak_v] ([sumak_i], [id], [n])) AS [sumak_d] WHERE [sumak_rn] = 1) AS [src] ([id], [n]) ON ([items].[id] = [src].[id]) WHEN NOT MATCHED THEN INSERT ([id], [n]) VALUES ([src].[id], [src].[n]);",
  )
  expect(q.params).toEqual([1, 10, 1, 11])
})

it("fromSelect is the source, its CTE in front of the MERGE", () => {
  const rows = db
    .selectFrom("src")
    .with("big", db.selectFrom("src").select("id"))
    .select("id", "n")
    .where(({ src }) => src.n.gt(5))
  const update = db
    .insertInto("items")
    .fromSelect(["id", "n"], rows)
    .onConflict(["id"])
    .doUpdate(({ excluded }) => ({ n: excluded.n }))
    .toSQL()
  expect(update.sql).toBe(
    "WITH [big] AS (SELECT [id] FROM [src]) MERGE INTO [items] WITH (HOLDLOCK) USING (SELECT [id], [n] FROM [src] WHERE ([n] > @p0)) AS [src] ([id], [n]) ON ([items].[id] = [src].[id]) WHEN MATCHED THEN UPDATE SET [n] = [src].[n] WHEN NOT MATCHED THEN INSERT ([id], [n]) VALUES ([src].[id], [src].[n]);",
  )
  const nothing = db
    .insertInto("items")
    .fromSelect(["id", "n"], db.selectFrom("src").select("id", "n"))
    .onConflict(["id"])
    .doNothing()
    .toSQL()
  expect(nothing.sql).toBe(
    "MERGE INTO [items] WITH (HOLDLOCK) USING (SELECT [id], [n] FROM (SELECT [id], [n], ROW_NUMBER() OVER (PARTITION BY [id] ORDER BY (SELECT NULL)) AS [sumak_rn] FROM (SELECT [id], [n] FROM [src]) AS [sumak_v] ([id], [n])) AS [sumak_d] WHERE [sumak_rn] = 1) AS [src] ([id], [n]) ON ([items].[id] = [src].[id]) WHEN NOT MATCHED THEN INSERT ([id], [n]) VALUES ([src].[id], [src].[n]);",
  )
})

it("a distinctOn() source is numbered and keeps no ORDER BY of its own", () => {
  const rows = db.selectFrom("src").select("id", "n").distinctOn("id").orderBy("id").orderBy("n")
  const q = db
    .insertInto("items")
    .fromSelect(["id", "n"], rows)
    .onConflict(["id"])
    .doUpdate(({ excluded }) => ({ n: excluded.n }))
    .toSQL()
  expect(q.sql).toContain("ROW_NUMBER() OVER (PARTITION BY [id] ORDER BY")
  expect(q.sql).toContain("AS [sumak_d] WHERE ([sumak_rn] = 1)) AS [src] ([id], [n]) ON (")
})

it("a locked source takes hints, and a lock on its CTE is refused", () => {
  const rows = db
    .selectFrom("src")
    .with("big", db.selectFrom("src").select("id"))
    .innerJoin("big", ({ src, big }) => big.id.eq(src.id))
    .select(({ src }) => ({ id: src.id, n: src.n }))
  const upsert = (source: typeof rows) =>
    db
      .insertInto("items")
      .fromSelect(["id", "n"], source)
      .onConflict(["id"])
      .doUpdate(({ excluded }) => ({ n: excluded.n }))
      .toSQL()
  expect(upsert(rows.lock({ mode: "update", of: ["src"] })).sql).toContain(
    "FROM [src] WITH (UPDLOCK, ROWLOCK) INNER JOIN [big] ON",
  )
  expect(() => upsert(rows.lock({ mode: "update" }))).toThrow(
    'on "big", which is not a table of the database',
  )
})

it("a table named src keeps its name and the source gets another", () => {
  const q = db.insertInto("src").values({ id: 1, n: 2 }).onConflict(["id"]).doNothing().toSQL()
  expect(q.sql).toBe(
    "MERGE INTO [src] WITH (HOLDLOCK) USING (VALUES (@p0, @p1)) AS [src_] ([id], [n]) ON ([src].[id] = [src_].[id]) WHEN NOT MATCHED THEN INSERT ([id], [n]) VALUES ([src_].[id], [src_].[n]);",
  )
})

it("a composite constraint and a unique index are conflict targets, in any order", () => {
  const pair = db.insertInto("pairs").values({ a: 1, b: 2 }).onConflict(["b", "a"]).doNothing()
  expect(pair.toSQL().sql).toContain("ON ([pairs].[a] = [src].[a] AND [pairs].[b] = [src].[b])")
  const index = db.insertInto("indexed").values({ code: "x" }).onConflict(["code"]).doNothing()
  expect(index.toSQL().sql).toContain("ON ([indexed].[code] = [src].[code])")
})

it("refuses a target the MERGE cannot match exactly", () => {
  const refuse = (build: () => { toSQL(): unknown }, message: string) => {
    expect(() => build().toSQL()).toThrow(UnsupportedDialectFeatureError)
    expect(() => build().toSQL()).toThrow(message)
  }
  refuse(
    () => db.insertInto("items").values({ id: 1, n: 1 }).onConflict(["n"]).doNothing(),
    "onConflict([n]) on columns that are not a primary key",
  )
  refuse(
    () => db.insertInto("loose").values({ code: "a" }).onConflict(["code"]).doNothing(),
    "onConflict([code]) on a nullable key",
  )
  refuse(
    () => db.insertInto("partial").values({ id: 1, code: "a" }).onConflict(["code"]).doNothing(),
    "onConflict([code]) on columns that are not a primary key",
  )
  refuse(
    () =>
      db.insertInto("accounts").values({ userEmail: "a", orgId: 1 }).onConflict(["id"]).doNothing(),
    "onConflict([id]) without a value for id",
  )
  refuse(
    () =>
      db
        .insertInto("items")
        .values([{ id: 1, n: 1 }, { id: 2 }])
        .onConflict(["id"])
        .doNothing(),
    "a value left to its DEFAULT",
  )
  refuse(
    () => db.insertInto("items").defaultValues().onConflict(["id"]).doNothing(),
    "defaultValues() with onConflict()",
  )
  refuse(
    () =>
      db
        .insertInto("items")
        .fromSelect(["id", "n"], db.selectFrom("src").select("id", "n").orderBy("n"))
        .onConflict(["id"])
        .doNothing(),
    "fromSelect() with ORDER BY and doNothing()",
  )
})

it("a constraint name is a type error and throws", () => {
  const insert = db.insertInto("items").values({ id: 1 })
  // @ts-expect-error ON CONFLICT ON CONSTRAINT is not available on mssql
  expect(() => insert.onConflict({ constraint: "items_pkey" }).doNothing().toSQL()).toThrow(
    UnsupportedDialectFeatureError,
  )
})

it("a column that is not inserted cannot be read from excluded", () => {
  const q = db
    .insertInto("items")
    .values({ id: 1 })
    .onConflict(["id"])
    .doUpdate(({ excluded }) => ({ n: excluded.n }))
  expect(() => q.toSQL()).toThrow("excluded.n is not in the insert")
})

it("a node built by hand without its keys is refused", () => {
  const node = db.insertInto("items").values({ id: 1 }).onConflict(["id"]).doNothing().build()
  const { keys: _, ...onConflict } = node.onConflict!
  expect(() => new MssqlPrinter().print({ ...node, onConflict })).toThrow(InvalidNodeError)
})

it("the multiTenant guard is in WHEN MATCHED, never in ON", () => {
  const q = make([multiTenant({ tables: ["accounts"], column: "orgId", tenantId: () => 7 })])
    .insertInto("accounts")
    .values({ userEmail: "a", orgId: 7 })
    .onConflict(["userEmail"])
    .doUpdate({ hits: 1 })
    .toSQL()
  expect(q.sql).toBe(
    "MERGE INTO [accounts] WITH (HOLDLOCK) USING (VALUES (@p0, @p1)) AS [src] ([user_email], [org_id]) ON ([accounts].[user_email] = [src].[user_email]) WHEN MATCHED AND ([accounts].[org_id] = @p2) THEN UPDATE SET [hits] = @p3 WHEN NOT MATCHED THEN INSERT ([user_email], [org_id]) VALUES ([src].[user_email], [src].[org_id]);",
  )
  expect(q.params).toEqual(["a", 7, 7, 1])
})

it("the caslAuthz update rule is in WHEN MATCHED", () => {
  const b = new AbilityBuilder(createMongoAbility)
  b.can("read", "Account")
  b.can("update", "Account", { orgId: 7 })
  const run = make([caslAuthz({ ability: b.build(), subjects: { accounts: "Account" } })])
    .insertInto("accounts")
    .values({ userEmail: "a", orgId: 7 })
    .onConflict(["userEmail"])
    .doUpdate({ hits: 1 })
    .toSQL()
  expect(run.sql).toContain("ON ([accounts].[user_email] = [src].[user_email]) WHEN MATCHED AND (")
})

it("onConflict() with no columns matches on every declared key", () => {
  const q = db.insertInto("twins").values({ id: 1, code: "a" }).onConflict().doNothing().toSQL()
  expect(q.sql).toBe(
    "MERGE INTO [twins] WITH (HOLDLOCK) USING (VALUES (@p0, @p1)) AS [src] ([id], [code]) ON ([twins].[id] = [src].[id] OR [twins].[code] = [src].[code]) WHEN NOT MATCHED THEN INSERT ([id], [code]) VALUES ([src].[id], [src].[code]);",
  )
  expect(q.params).toEqual([1, "a"])
})

it("an identity key that is left out also leaves the condition", () => {
  const q = db
    .insertInto("accounts")
    .values({ userEmail: "a", orgId: 1 })
    .onConflict()
    .doNothing()
    .toSQL()
  expect(q.sql).toContain("ON ([accounts].[user_email] = [src].[user_email]) WHEN NOT MATCHED")
})

it("onConflict() with no columns refuses what it cannot decide", () => {
  const refuse = (build: () => { toSQL(): unknown }, message: string) => {
    expect(() => build().toSQL()).toThrow(UnsupportedDialectFeatureError)
    expect(() => build().toSQL()).toThrow(message)
  }
  refuse(
    () => db.insertInto("loose").values({ code: "a" }).onConflict().doNothing(),
    "a nullable unique key (code)",
  )
  refuse(
    () => db.insertInto("partial").values({ id: 1, code: "a" }).onConflict().doNothing(),
    "a filtered unique key (code)",
  )
  refuse(
    () =>
      db
        .insertInto("twins")
        .fromSelect(["id"] as never, db.selectFrom("src").select("id") as never)
        .onConflict()
        .doNothing(),
    "no value for the key column code",
  )
  refuse(
    () =>
      db
        .insertInto("twins")
        .values([
          { id: 1, code: "a" },
          { id: 2, code: "b" },
        ])
        .onConflict()
        .doNothing(),
    "several rows on a table with several unique keys",
  )
  refuse(
    () =>
      db
        .insertInto("twins")
        .fromSelect(
          ["id", "code"],
          db
            .selectFrom("src")
            .select("id")
            .select({ code: val("x") }),
        )
        .onConflict()
        .doNothing(),
    "several rows on a table with several unique keys",
  )
})
