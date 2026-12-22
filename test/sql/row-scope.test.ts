import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import type { PGlite } from "@electric-sql/pglite"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { RowScopeError } from "../../src/errors.ts"
import { caslAuthz, multiTenant, softDelete } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, serial, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sqlFile } from "../../src/sql.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import { describerOn } from "./describe-on-pglite.ts"
import type { Describer } from "./describe-on-pglite.ts"

const schema = defineSchema({
  tables: {
    posts: {
      id: serial().primaryKey(),
      title: text().notNull(),
      tenant_id: integer().notNull(),
      deleted_at: timestamptz(),
    },
    labels: { id: serial().primaryKey(), name: text().notNull() },
  },
})
  .views(({ db }) => ({ titles: db.selectFrom("posts").select("id", "title") }))
  .views(({ db }) => ({ titles_of_titles: db.selectFrom("titles").select("id") }))

let pg: PGlite
let on: Describer
const sent: string[] = []

beforeAll(async () => {
  pg = await sharedPglite()
  on = await describerOn(pg, schema)
  await pg.exec(`
    CREATE FUNCTION peek() RETURNS bigint LANGUAGE sql AS 'SELECT count(*) FROM posts';
    CREATE VIEW peeking AS SELECT peek() AS n`)
}, 60_000)

beforeEach(() => {
  sent.length = 0
})

const connect = (...plugins: SumakPlugin[]) => {
  const driver = pgliteDriver(pg)
  return sumak({
    dialect: pgDialect(),
    schema,
    plugins,
    driver: {
      ...driver,
      query: (sql, params, options) => {
        sent.push(sql)
        return driver.query(sql, params, options)
      },
    },
  })
}

function ability() {
  const { can, build } = new AbilityBuilder(createMongoAbility)
  can("read", "Post", { tenant_id: 1 })
  return build()
}

const PLUGINS: Record<string, () => SumakPlugin> = {
  multiTenant: () => multiTenant({ tables: ["posts"], tenantId: 1 }),
  softDelete: () => softDelete({ tables: ["posts"] }),
  caslAuthz: () => caslAuthz({ ability: ability(), subjects: { posts: "Post" } }),
}

const compile = async (statement: string, path?: string) =>
  sqlFile<Record<never, never>, Record<string, unknown>, "pg">(await on.source(statement, path))

const REACHES_POSTS: readonly [string, string][] = [
  ["SELECT", "SELECT title FROM posts"],
  ["a quoted and qualified name", 'SELECT title FROM public."posts"'],
  ["TABLESAMPLE", "SELECT title FROM posts TABLESAMPLE BERNOULLI (10)"],
  ["a set operation", "SELECT name FROM labels UNION SELECT title FROM posts"],
  ["a join", "SELECT l.name FROM labels l JOIN posts p ON p.id = l.id"],
  ["a join the planner drops", "SELECT l.name FROM labels l LEFT JOIN posts p ON p.id = l.id"],
  ["a subquery", "SELECT name FROM labels WHERE EXISTS (SELECT 1 FROM posts)"],
  ["a common table expression", "WITH p AS (SELECT id FROM posts) SELECT id FROM p"],
  ["one nobody reads", "WITH p AS (SELECT id FROM posts) SELECT name FROM labels"],
  ["a view", "SELECT id FROM titles"],
  ["a view of a view", "SELECT id FROM titles_of_titles"],
  ["INSERT", "INSERT INTO posts (title, tenant_id) VALUES ('a', 2)"],
  ["INSERT ... SELECT", "INSERT INTO labels (name) SELECT title FROM posts"],
  ["UPDATE", "UPDATE posts SET title = 'a'"],
  ["UPDATE ... FROM", "UPDATE labels SET name = p.title FROM posts p WHERE p.id = labels.id"],
  ["DELETE", "DELETE FROM posts"],
  ["DELETE ... USING", "DELETE FROM labels USING posts WHERE posts.id = labels.id"],
  ["MERGE", "MERGE INTO labels l USING posts p ON p.id = l.id WHEN MATCHED THEN DELETE"],
]

describe.each(Object.keys(PLUGINS))("%s and SQL files", (name) => {
  const db = () => connect(PLUGINS[name]!())

  it.each(REACHES_POSTS)("refuses %s before anything is sent", async (_, statement) => {
    const query = await compile(statement)
    expect(() => query(db())).toThrow(RowScopeError)
    expect(() => query(db())).toThrow(expect.objectContaining({ plugin: name, table: "posts" }))
    expect(sent).toEqual([])
  })

  it.each([
    ["a function of the user", "SELECT peek() AS n"],
    ["a view that calls one", "SELECT n FROM peeking"],
    [
      "a function that runs SQL text",
      "SELECT query_to_xml('SELECT * FROM posts', true, false, '')::text AS x",
    ],
    ["one in FROM", "SELECT word FROM ts_stat('SELECT to_tsvector(title) FROM posts')"],
  ])("refuses %s, whose tables nobody knows, under the name of the file", async (_, statement) => {
    const query = await compile(statement, "src/opaque.sql")
    expect(() => query(db())).toThrow(
      expect.objectContaining({ name: "RowScopeError", plugin: name, table: "src/opaque.sql" }),
    )
    expect(sent).toEqual([])
  })

  it("lets a file on other tables through", async () => {
    const query = await compile("SELECT lower(name) AS name FROM labels")
    expect(await query(db()).many()).toEqual([])
    expect(sent).toEqual(["SELECT lower(name) AS name FROM labels"])
  })

  it("lets a file through that says why", async () => {
    const statement = "SELECT count(*) AS n FROM posts"
    const query = await compile(`-- @unscoped the billing report counts every tenant\n${statement}`)
    expect(await query(db()).one()).toEqual({ n: 0n })
    expect(sent).toEqual([statement])
  })

  it("refuses the file in a transaction too", async () => {
    const query = await compile("SELECT title FROM posts")
    await expect(db().transaction(async (trx) => query(trx).many())).rejects.toThrow(RowScopeError)
  })

  it("names its tables on the plugin", () => {
    expect(PLUGINS[name]!().rowScope).toEqual({ plugin: name, tables: ["posts"] })
  })
})

describe("a SQL file and an instance", () => {
  it("runs any file when no plugin filters rows", async () => {
    const query = await compile("SELECT title FROM titles")
    expect(await query(connect()).many()).toEqual([])
  })

  it("refuses the file on an instance made with db.use()", async () => {
    const query = await compile("SELECT title FROM posts")
    expect(() => query(connect().use(PLUGINS.multiTenant!()))).toThrow(RowScopeError)
  })

  it("does not take an empty reason", async () => {
    const source = await on.source("SELECT title FROM posts")
    const query = sqlFile<Record<never, never>, { title: string }, "pg">({
      ...source,
      unscoped: " ",
    })
    expect(() => query(connect(PLUGINS.softDelete!()))).toThrow(RowScopeError)
    expect(await on.problem("-- @unscoped\nSELECT title FROM posts")).toMatchObject({
      message: "@unscoped needs a reason after it",
    })
  })

  it.each(["CALL refresh()", "EXECUTE plan"])("has no file with %s", async (statement) => {
    expect((await on.problem(statement)).message).toMatch(/^a SQL file holds one SELECT/)
  })
})
