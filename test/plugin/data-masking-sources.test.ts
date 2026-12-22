import { describe, expect, it } from "vitest"

import { col, lit } from "../../src/ast/expression.ts"
import type { ExpressionNode } from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { buildOutputSources } from "../../src/driver/result-sources.ts"
import type { Driver, Row } from "../../src/driver/types.ts"
import { RawResultNotScopedError } from "../../src/errors.ts"
import { dataMasking } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { sql } from "../../src/query/sql.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import {
  coalesce,
  concat,
  count,
  highlight,
  jsonAgg,
  jsonBuildObject,
  lower,
  max,
  min,
  textRank,
  textSearch,
} from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), email: text(), name: text() },
    posts: { id: serial().primaryKey(), author: text(), title: text() },
  },
})

const EMAIL = "alice@example.com"
const MASKED = "al***@example.com"

function make(rows: Row[], raw?: "throw" | "byName") {
  const driver: Driver = mockDriver("sqlite", {
    async query() {
      return rows.map((r) => ({ ...r }))
    },
    async execute() {
      return { affected: 0 }
    },
    async *stream() {
      for (const r of rows) yield { ...r }
    },
  })
  return sumak({
    dialect: sqliteDialect(),
    driver,
    schema,
    plugins: [dataMasking({ rules: [{ column: "email", mask: "email" }], raw })],
  })
}

const one = (row: Row) => make([row])

const camelKeys: SumakPlugin = {
  name: "camel-keys",
  perRow: true,
  transformResult: (rows) =>
    rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key.replaceAll(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
          value,
        ]),
      ),
    ),
}

describe("dataMasking by source column", () => {
  it("masks an aliased column", async () => {
    const rows = await one({ contact: EMAIL })
      .selectFrom("users")
      .select(({ users }) => ({ contact: users.email }))
      .many()
    expect(rows).toEqual([{ contact: MASKED }])
  })

  it("masks a column aliased through a join", async () => {
    const rows = await one({ who: EMAIL, title: "t" })
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.author.eq(users.name))
      .select(({ users, posts }) => ({ who: users.email, title: posts.title }))
      .many()
    expect(rows).toEqual([{ who: MASKED, title: "t" }])
  })

  it("masks through a derived table and a CTE", async () => {
    const db = one({ shown: EMAIL })
    const inner = db.selectFrom("users").select(({ users }) => ({ shown: users.email }))
    const derived = await db
      .selectFrom(inner.as("t"))
      .select(({ t }) => ({ shown: t.shown }))
      .many()
    expect(derived).toEqual([{ shown: MASKED }])
    const viaCte = await db
      .selectFrom("users")
      .with("c", inner)
      .select(({ users }) => ({ shown: users.email }))
      .many()
    expect(viaCte).toEqual([{ shown: MASKED }])
  })

  it("masks select * and returning", async () => {
    const db = one({ id: 1, email: EMAIL, name: "A" })
    expect(await db.selectFrom("users").selectAll().many()).toEqual([
      { id: 1, email: MASKED, name: "A" },
    ])
    const inserted = await one({ contact: EMAIL })
      .insertInto("users")
      .values({ name: "A" })
      .returning(({ users }) => ({ contact: users.email }))
      .many()
    expect(inserted).toEqual([{ contact: MASKED }])
  })

  it("masks a column that a write returns from a renamed source", async () => {
    const driver: Driver = mockDriver("pg", {
      async query() {
        return [{ shown: EMAIL }]
      },
      async execute() {
        return { affected: 0 }
      },
    })
    const db = sumak({
      dialect: pgDialect(),
      driver,
      schema,
      plugins: [dataMasking({ rules: [{ column: "email", mask: "email" }] })],
    })
    const source = db
      .selectFrom("users")
      .select(({ users }) => ({ who: users.name, contact: users.email }))
      .as("u")
    const updated = await db
      .update("posts")
      .from(source)
      .set({ title: "t" })
      .where(({ posts, u }) => posts.author.eq(u.who))
      .returning(({ u }) => ({ shown: u.contact }))
      .many()
    expect(updated).toEqual([{ shown: MASKED }])
    const deleted = await db
      .deleteFrom("posts")
      .using(source)
      .where(({ posts, u }) => posts.author.eq(u.who))
      .returning(({ u }) => ({ shown: u.contact }))
      .many()
    expect(deleted).toEqual([{ shown: MASKED }])
  })

  it("masks a configured output name even when its source is another column", async () => {
    const rows = await one({ email: "bob@example.com" })
      .selectFrom("users")
      .select(({ users }) => ({ email: users.name }))
      .many()
    expect(rows).toEqual([{ email: "bo***@example.com" }])
  })

  it("masks min, max, coalesce and cast of the column as the column's value", async () => {
    const db = one({ a: EMAIL, b: EMAIL, c: EMAIL, d: EMAIL })
    const rows = await db
      .selectFrom("users")
      .select(({ users }) => ({
        a: min(users.email),
        b: max(users.email),
        c: coalesce(users.email, "none"),
        d: users.email.cast("text"),
      }))
      .many()
    expect(rows).toEqual([{ a: MASKED, b: MASKED, c: MASKED, d: MASKED }])
  })

  it.each([
    [
      "concat",
      () => (q: ReturnType<typeof make>) =>
        q.selectFrom("users").select(({ users }) => ({ o: concat(users.email, "!") })),
    ],
    [
      "lower",
      () => (q: ReturnType<typeof make>) =>
        q.selectFrom("users").select(({ users }) => ({ o: lower(users.email) })),
    ],
    [
      "jsonAgg",
      () => (q: ReturnType<typeof make>) =>
        q.selectFrom("users").select(({ users }) => ({ o: jsonAgg(users.email) })),
    ],
    [
      "jsonBuildObject",
      () => (q: ReturnType<typeof make>) =>
        q.selectFrom("users").select(({ users }) => ({ o: jsonBuildObject({ e: users.email }) })),
    ],
    [
      "an sql template",
      () => (q: ReturnType<typeof make>) =>
        q.selectFrom("users").select(({ users }) => ({ o: sql`upper(${users.email})` })),
    ],
    [
      "raw text in a template",
      () => (q: ReturnType<typeof make>) =>
        q.selectFrom("users").select(() => ({ o: sql`upper(email)` })),
    ],
  ])("throws for %s of the column, naming the output and the column", async (_name, make1) => {
    const q = make1()(one({ o: JSON.stringify(EMAIL) }))
    const error = await q.many().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RawResultNotScopedError)
    const failure = error as RawResultNotScopedError
    expect(failure.code).toBe("SUMAK_RESULT_NOT_SCOPED")
    expect(failure.output).toBe("o")
    expect(failure.columns).toEqual(["email"])
    expect(failure.message).toContain('output "o"')
    expect(failure.message).toContain('"email"')
  })

  it("masks a collated column, and throws for highlight(), which can return any column", async () => {
    const collated = await one({ o: EMAIL })
      .selectFrom("users")
      .select(({ users }) => ({ o: users.email.collate("NOCASE") }))
      .many()
    expect(collated).toEqual([{ o: MASKED }])
    const error = await one({ o: EMAIL })
      .selectFrom("users")
      .select(({ users }) => ({
        o: highlight(textSearch([users.name], "a"), { column: 1, start: "<", stop: ">" }),
      }))
      .many()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RawResultNotScopedError)
    const ranked = await one({ o: 1.5 })
      .selectFrom("users")
      .select(({ users }) => ({ o: textRank(textSearch([users.email], "a")) }))
      .many()
    expect(ranked).toEqual([{ o: 1.5 }])
  })

  it("throws for raw text that writes the column in another case", async () => {
    const error = await one({ o: EMAIL })
      .selectFrom("users")
      .select({ o: sql`EMAIL` })
      .many()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RawResultNotScopedError)
  })

  it("throws when a plugin before it renamed the output", async () => {
    const driver: Driver = mockDriver("sqlite", {
      connection: "single",
      query: async () => [{ contact_info: EMAIL }],
      execute: async () => ({ affected: 0 }),
    })
    const masking = dataMasking({ rules: [{ column: "email", mask: "email" }] })
    const read = (plugins: SumakPlugin[]) =>
      sumak({ dialect: sqliteDialect(), driver, schema, plugins })
        .selectFrom("users")
        .select(({ users }) => ({ contact_info: users.email }))
        .many()
    await expect(read([camelKeys, masking])).rejects.toThrow(RawResultNotScopedError)
    expect(await read([masking, camelKeys])).toEqual([{ contactInfo: MASKED }])
  })

  it("throws for an expression through a derived table", async () => {
    const db = one({ o: EMAIL })
    const inner = db.selectFrom("users").select(({ users }) => ({ shown: users.email }))
    const error = await db
      .selectFrom(inner.as("t"))
      .select(({ t }) => ({ o: lower(t.shown) }))
      .many()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RawResultNotScopedError)
  })

  it("throws for a UNION that puts the column under another name", async () => {
    const db = one({ v: EMAIL })
    const error = await db
      .selectFrom("users")
      .select(({ users }) => ({ v: users.name }))
      .union(db.selectFrom("users").select(({ users }) => ({ v: users.email })))
      .many()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RawResultNotScopedError)
  })

  it("throws for an unnamed output that reads the column", () => {
    const node = one({})
      .selectFrom("users")
      .select(({ users }) => ({ o: lower(users.email) }))
      .build()
    const unnamed = {
      ...node,
      columns: node.columns.map((c): ExpressionNode => {
        let bare = c
        while (bare.type === "aliased_expr") bare = bare.expr
        return { ...bare, alias: undefined } as ExpressionNode
      }),
    }
    const sources = buildOutputSources(unnamed, schema.normalized)
    expect(sources).toEqual({ outputs: {}, unnamed: ["email"] })
    const plugin = dataMasking({ rules: [{ column: "email", mask: "email" }] })
    const error = (() => {
      try {
        plugin.transformResult!([{ "lower(email)": EMAIL }], {
          node: unnamed,
          outputSources: sources,
        })
      } catch (e) {
        return e
      }
    })()
    expect(error).toBeInstanceOf(RawResultNotScopedError)
    expect((error as RawResultNotScopedError).output).toBe("(unnamed)")
  })

  it.each([
    [
      "date_interval",
      { type: "date_interval", expr: col("email"), amount: 1, unit: "day", alias: "o" },
      ["email"],
    ],
    [
      "full_text_search",
      { type: "full_text_search", columns: [col("email")], query: lit("a"), alias: "o" },
      [],
    ],
  ] satisfies [string, ExpressionNode, string[]][])(
    "names the output of a %s node by its own alias",
    (_kind, node, columns) => {
      const query = { ...one({}).selectFrom("users").select("id").build(), columns: [node] }
      expect(buildOutputSources(query, schema.normalized)).toEqual({
        outputs: { o: { columns, exact: false } },
        unnamed: [],
      })
    },
  )

  it("leaves count() and comparisons of the column unmasked, decoded to their type", async () => {
    const rows = await one({ n: 3, same: 1 })
      .selectFrom("users")
      .select(({ users }) => ({ n: count(users.email), same: users.email.eq("x") }))
      .many()
    expect(rows).toEqual([{ n: 3, same: true }])
  })

  it("leaves expressions of other columns alone", async () => {
    const rows = await one({ o: "ALICE" })
      .selectFrom("users")
      .select(({ users }) => ({ o: lower(users.name) }))
      .many()
    expect(rows).toEqual([{ o: "ALICE" }])
  })

  it("does the same through one, first, stream and a prepared query", async () => {
    const db = one({ contact: EMAIL })
    const query = () => db.selectFrom("users").select(({ users }) => ({ contact: users.email }))
    expect(await query().one()).toEqual({ contact: MASKED })
    expect(await query().first()).toEqual({ contact: MASKED })
    const streamed: unknown[] = []
    for await (const row of query().stream()) streamed.push(row)
    expect(streamed).toEqual([{ contact: MASKED }])
    expect(await db.prepared(query().toCompiled()).many({})).toEqual([{ contact: MASKED }])
  })

  it("leaves a template over other columns alone", async () => {
    const db = one({ o: EMAIL })
    const rows = await db
      .selectFrom("posts")
      .select(({ posts }) => ({
        o: sql`(select upper(${posts.author}))`,
      }))
      .many()
    expect(rows).toEqual([{ o: EMAIL }])
  })
})

describe("dataMasking with database names that differ", () => {
  const renamed = defineSchema({
    casing: "snake_case",
    tables: { users: { id: serial().primaryKey(), workEmail: text(), phone: text().name("tel") } },
  })
  const over = (rows: Row[], raw?: "throw" | "byName") =>
    sumak({
      dialect: sqliteDialect(),
      driver: mockDriver("sqlite", {
        connection: "single",
        query: async () => rows.map((r) => ({ ...r })),
        execute: async () => ({ affected: 0 }),
      }),
      schema: renamed,
      plugins: [
        dataMasking({
          rules: [
            { column: "workEmail", mask: "email" },
            { column: "phone", mask: "phone" },
          ],
          raw,
        }),
      ],
    })

  it("masks raw rows by the database name", async () => {
    const rows = [{ work_email: EMAIL, tel: "+1234567890", n: 1 }]
    const masked = [{ work_email: MASKED, tel: "***7890", n: 1 }]
    expect(await over(rows).raw`select * from users`.many()).toEqual(masked)
    expect(await over(rows, "byName").raw`select * from users`.many()).toEqual(masked)
  })

  it("refuses a template that writes the database name", async () => {
    const error = await over([{ o: EMAIL }])
      .selectFrom("users")
      .select({ o: sql`lower(work_email)` })
      .many()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RawResultNotScopedError)
  })

  it("masks a builder query by the key", async () => {
    const rows = await over([{ c: EMAIL }])
      .selectFrom("users")
      .select(({ users }) => ({ c: users.workEmail }))
      .many()
    expect(rows).toEqual([{ c: MASKED }])
  })
})

describe("dataMasking raw option", () => {
  it('default "throw" names the option in the message', async () => {
    const error = await make([{ n: 1 }]).raw`select count(*) n from users`.many().catch((e) => e)
    expect(error).toBeInstanceOf(RawResultNotScopedError)
    expect((error as Error).message).toContain('raw: "byName"')
  })

  it('"byName" masks the configured names and returns the rest', async () => {
    const db = make([{ n: 1, email: EMAIL }], "byName")
    expect(await db.raw`select count(*) n, email from users`.many()).toEqual([
      { n: 1, email: MASKED },
    ])
    const counted = make([{ n: 1 }], "byName")
    expect(await counted.raw`select count(*) n from users`.many()).toEqual([{ n: 1 }])
  })

  it("refuses another value", () => {
    expect(() => dataMasking({ rules: [], raw: "x" as never })).toThrow(
      'raw must be "throw" or "byName"',
    )
  })
})
