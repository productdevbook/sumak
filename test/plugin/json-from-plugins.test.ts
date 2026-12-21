import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import type { Driver, Row } from "../../src/driver/types.ts"
import { RawResultNotScopedError, RowScopeError } from "../../src/errors.ts"
import {
  caslAuthz,
  dataMasking,
  jsonArrayFrom,
  jsonObjectFrom,
  multiTenant,
  queryLimit,
  softDelete,
  subjectType,
  sumak,
} from "../../src/index.ts"
import { unnest } from "../../src/pg.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { mockDriver } from "../helpers/driver.ts"
import { engineNames, engines } from "../query/json-from-cases.ts"
import type { EngineName } from "../query/json-from-cases.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), email: text().notNull() },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      email: text(),
      tenant_id: integer(),
      deleted_at: timestamp(),
    },
  },
})

const dbWith = (plugins: SumakPlugin[], engine: EngineName = "pg", driver?: Driver) =>
  sumak({
    dialect: engines[engine] as (typeof engines)["pg"],
    schema,
    plugins,
    ...(driver ? { driver } : {}),
  })

type Db = ReturnType<typeof dbWith>

const nested = (db: Db) =>
  db.selectFrom("users").select(({ users }) => ({
    email: users.email,
    posts: jsonArrayFrom(
      db
        .selectFrom("posts")
        .select("id", "email")
        .where(({ posts }) => posts.userId.eq(users.id)),
    ),
  }))

const answering = (rows: Row[]): Driver =>
  mockDriver("pg", {
    query: async () => rows,
    execute: async () => ({ affected: 0 }),
    async *stream() {
      yield* rows
    },
  })

const ROWS = (): Row[] => [
  {
    email: "ann@x.com",
    posts: [
      { id: 1, email: "ann@x.com" },
      { id: 2, email: null },
    ],
  },
  { email: "bob@x.com", posts: [] },
]

describe("masking inside a nested query", () => {
  it("refuses the elements of a masked array column of the outer row", async () => {
    const db = sumak({
      dialect: engines.pg,
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), secrets: text().array() } },
      }),
      plugins: [dataMasking({ rules: [{ column: "secrets", mask: () => "***" }] })],
      driver: answering([{ all: [{ v: "a" }] }]),
    })
    const query = db.selectFrom("users").select(({ users }) => ({
      all: jsonArrayFrom(db.selectFrom(unnest(users.secrets).as("s", ["v"])).select("v")),
    }))
    await expect(query.many()).rejects.toBeInstanceOf(RawResultNotScopedError)
  })
})

describe("row scoping inside a nested query", () => {
  it.each(engineNames)("multiTenant filters the nested table on %s", (engine) => {
    const query = nested(
      dbWith([multiTenant({ tables: ["posts"], tenantId: () => 7 })], engine),
    ).toSQL()
    expect(query.sql).toMatch(/FROM .posts. WHERE .*tenant_id/)
    expect(query.params).toEqual([7])
  })

  it("multiTenant without a tenant id refuses the statement", () => {
    const db = dbWith([multiTenant({ tables: ["posts"], tenantId: () => undefined })])
    expect(() => nested(db).toSQL()).toThrow(RowScopeError)
  })

  it.each(engineNames)("softDelete filters the nested table on %s", (engine) => {
    const { sql } = nested(dbWith([softDelete({ tables: ["posts"] })], engine)).toSQL()
    expect(sql).toMatch(/FROM .posts. WHERE .*deleted_at.{1,2} IS NULL/)
  })

  it.each(engineNames)("caslAuthz filters the nested table on %s", (engine) => {
    const { can, build } = new AbilityBuilder(createMongoAbility)
    can("read", "Post", { userId: 42 })
    can("read", "User")
    const plugin = caslAuthz({ ability: build(), subjects: { posts: "Post", users: "User" } })
    const query = nested(dbWith([plugin], engine)).toSQL()
    expect(query.sql).toMatch(/FROM .posts. WHERE/)
    expect(query.params).toEqual([42])
  })

  it("filters the second level", () => {
    const db = dbWith([softDelete({ tables: ["posts"] })])
    const { sql } = db
      .selectFrom("users")
      .select({
        a: jsonArrayFrom(
          db.selectFrom("users").select({ b: jsonArrayFrom(db.selectFrom("posts").select("id")) }),
        ),
      })
      .toSQL()
    expect(sql).toContain('"deleted_at" IS NULL')
  })
})

describe("queryLimit and nested queries", () => {
  it("limits the statement and not the nested rows", () => {
    const { sql, params } = nested(dbWith([queryLimit({ maxRows: 50 })])).toSQL()
    expect(sql.split("LIMIT ").length - 1).toBe(1)
    expect(sql).toMatch(/LIMIT \$1$/)
    expect(params).toEqual([50])
  })

  it("leaves subqueries and CTEs as they are", () => {
    const db = dbWith([queryLimit({ maxRows: 50 })])
    const ids = db.selectFrom("posts").select("userId")
    expect(
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.id.in(ids))
        .toSQL().sql,
    ).toBe('SELECT "id" FROM "users" WHERE ("id" IN (SELECT "userId" FROM "posts")) LIMIT $1')
  })
})

describe("result plugins and nested rows", () => {
  const masked = [
    {
      email: "an***@x.com",
      posts: [
        { id: 1, email: "an***@x.com" },
        { id: 2, email: null },
      ],
    },
    { email: "bo***@x.com", posts: [] },
  ]
  const masking = () => dataMasking({ rules: [{ column: "email", mask: "email" }] })

  it("masks a column of a nested row, also in a stream", async () => {
    const db = dbWith([masking()], "pg", answering(ROWS()))
    expect(await nested(db).many()).toEqual(masked)
    const streaming = dbWith([masking()], "pg", answering(ROWS()))
    const out: unknown[] = []
    for await (const row of nested(streaming).stream()) out.push(row)
    expect(out).toEqual(masked)
  })

  describe("dataMasking follows a column under another name", () => {
    const answer = () => [{ list: [{ mail: "ann@x.com" }] }]
    const hidden = [{ list: [{ mail: "an***@x.com" }] }]
    const db = dbWith([masking()], "pg", answering(answer()))
    const mails = () => db.selectFrom("users").select(({ users }) => ({ mail: users.email }))
    const lists = () => db.selectFrom("users").select({ list: jsonArrayFrom(mails()) })

    it("through a CTE of the statement", async () => {
      const query = db
        .with("c", mails())
        .selectFrom("users")
        .select({ list: jsonArrayFrom(db.with("c", mails()).selectFrom("c").select("mail")) })
      expect(await query.many()).toEqual(hidden)
    })

    it("from a derived table of the outer query", async () => {
      const query = db.selectFrom(mails().as("q")).select(({ q }) => ({
        list: jsonArrayFrom(db.selectFrom("posts").select({ mail: q.mail })),
      }))
      expect(await query.many()).toEqual(hidden)
    })

    it("in a later operand of a UNION ALL", async () => {
      const titles = db.selectFrom("users").select({
        list: jsonArrayFrom(db.selectFrom("posts").select(({ posts }) => ({ mail: posts.id }))),
      })
      await expect((titles as any).unionAll(lists()).many()).rejects.toBeInstanceOf(
        RawResultNotScopedError,
      )
      expect(await lists().unionAll(lists()).many()).toEqual(hidden)
    })

    it("refuses a text made from nested rows", async () => {
      const query = db
        .selectFrom(lists().as("z"))
        .select(({ z }) => ({ list: (z.list as any).cast("text") }))
      await expect(query.many()).rejects.toBeInstanceOf(RawResultNotScopedError)
    })
  })

  it("tags nested rows with the subject of their own table", async () => {
    const plugin = subjectType({ tables: { posts: "Post", users: "User" } })
    const db = dbWith([plugin], "pg", answering([{ email: "a", one: { id: 1 } }]))
    const [row] = await db
      .selectFrom("users")
      .select(({ users }) => ({
        email: users.email,
        one: jsonObjectFrom(db.selectFrom("posts").select("id")),
      }))
      .many()
    expect(row).toMatchObject({ __typename: "User", one: { id: 1, __typename: "Post" } })
  })

  it("runs result:transform once, on the rows of the statement", async () => {
    const db = dbWith([], "pg", answering(ROWS()))
    const seen: unknown[] = []
    db.hook("result:transform", (rows) => {
      seen.push(rows)
      return rows
    })
    await nested(db).many()
    expect(seen).toEqual([ROWS()])
  })
})
