import { describe, expect, it } from "vitest"

import { rewrite } from "./rewrite.ts"

const schema = `import { defineSchema, integer, serial, text } from "sumak"

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      full_name: text().notNull(),
      "zip_code": text(),
    },
    posts: {
      id: serial().primaryKey(),
      author_id: integer().references("users", "id"),
    },
  },
})
`
const db = `import { camelCase, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import { schema } from "./schema.ts"

export const db = sumak({ dialect: pgDialect(), schema, plugins: [camelCase()] })
`
const project = (queries: string) => {
  const result = rewrite({ "schema.ts": schema, "db.ts": db, "queries.ts": queries })
  return { ...result, queries: result.files["queries.ts"]! }
}

describe("camelCase()", () => {
  it("becomes casing over camelCase keys", () => {
    const { files, places } = rewrite({ "schema.ts": schema, "db.ts": db })
    expect(files["schema.ts"]).toBe(`import { defineSchema, integer, serial, text } from "sumak"

export const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      fullName: text().notNull(),
      "zipCode": text(),
    },
    posts: {
      id: serial().primaryKey(),
      authorId: integer().references("users", "id"),
    },
  },
})
`)
    expect(files["db.ts"]).toBe(`import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import { schema } from "./schema.ts"

export const db = sumak({ dialect: pgDialect(), schema })
`)
    expect(places).toEqual([])
  })

  it("names a column casing would print differently", () => {
    const { files } = rewrite({
      "a.ts": `import { camelCase, defineSchema, integer, softDelete, sumak, text } from "sumak"
const schema = defineSchema({ tables: { t: { utm_a_b: text(), userId: integer(), line_2: text() , parent_id: integer().references("t", "parent_id") } } })
export const db = sumak({ dialect, schema, plugins: [softDelete({ tables: [] }), camelCase()] })
`,
    })
    expect(files["a.ts"]).toBe(
      `import { defineSchema, integer, softDelete, sumak, text } from "sumak"
const schema = defineSchema({ casing: "snake_case", tables: { t: { utmAB: text().name("utm_a_b"), userId: integer().name("userId"), line_2: text() , parentId: integer().references("t", "parentId") } } })
export const db = sumak({ dialect, schema, plugins: [softDelete({ tables: [] })] })
`,
    )
  })

  it("follows the options of defineTable()", () => {
    const { files } = rewrite({
      "db.ts": db,
      "schema.ts": `import { defineSchema, defineTable, integer, text } from "sumak"
const members = defineTable(
  "members",
  { team_id: integer(), user_id: integer(), role: text() },
  {
    constraints: {
      primaryKey: ["team_id", "user_id"],
      foreignKeys: [{ name: "team_id", columns: ["team_id"], references: { table: "t", columns: ["user_id"] } }],
    },
    indexes: [{ name: "user_id", columns: ["role", { column: "user_id", direction: "DESC" }] }],
  },
)
export const schema = defineSchema({ tables: { members } })
`,
    })
    const text = files["schema.ts"]!
    expect(text).toContain("{ teamId: integer(), userId: integer(), role: text() }")
    expect(text).toContain('primaryKey: ["teamId", "userId"]')
    expect(text).toContain(
      '{ name: "team_id", columns: ["teamId"], references: { table: "t", columns: ["userId"] } }',
    )
    expect(text).toContain(
      '{ name: "user_id", columns: ["role", { column: "userId", direction: "DESC" }] }',
    )
  })

  it("renames the columns in the statements", () => {
    const { queries, places } = project(`import { db } from "./db.ts"
db.selectFrom("users").select("id", "full_name").where(({ users }) => users.full_name.eq("a")).orderBy("full_name", "DESC").many()
db.selectFrom("users", "u").select(({ u: row }) => ({ full_name: row.full_name, n: row.id })).toSQL()
db.selectFrom("posts").$if(on, (q) => q.where((t) => t.posts.author_id.eq(1))).selectAll()
db.insertInto("users").values([{ full_name, zip_code: "1" }]).onConflict(["zip_code"]).doUpdate(({ excluded }) => ({ full_name: excluded.full_name })).returning("full_name").one()
trx.update("posts").set({ author_id: 2 }).where(({ posts }) => { return posts.author_id.isNull() }).exec()
db.selectFrom(db.values("v", [{ author_id: 1 }])).select(({ v }) => ({ n: v.author_id }))
db.mergeInto("posts").using("users", "s", ({ posts, s }) => posts.author_id.eq(s.id)).whenMatched().update({ author_id: 1 }).whenNotMatched().insert(({ s }) => ({ author_id: s.id })).exec()
`)
    expect(queries).toBe(`import { db } from "./db.ts"
db.selectFrom("users").select("id", "fullName").where(({ users }) => users.fullName.eq("a")).orderBy("fullName", "DESC").many()
db.selectFrom("users", "u").select(({ u: row }) => ({ fullName: row.fullName, n: row.id })).toSQL()
db.selectFrom("posts").$if(on, (q) => q.where((t) => t.posts.authorId.eq(1))).selectAll()
db.insertInto("users").values([{ fullName: full_name, zipCode: "1" }]).onConflict(["zipCode"]).doUpdate(({ excluded }) => ({ fullName: excluded.fullName })).returning("fullName").one()
trx.update("posts").set({ authorId: 2 }).where(({ posts }) => { return posts.authorId.isNull() }).exec()
db.selectFrom(db.values("v", [{ authorId: 1 }])).select(({ v }) => ({ n: v.authorId }))
db.mergeInto("posts").using("users", "s", ({ posts, s }) => posts.authorId.eq(s.id)).whenMatched().update({ authorId: 1 }).whenNotMatched().insert(({ s }) => ({ authorId: s.id })).exec()
`)
    expect(places).toEqual([])
  })

  it("leaves a name that is bound again, and what comes after the statement has run", () => {
    const code = `import { db } from "./db.ts"
db.selectFrom("users").select("id").where(({ users }) => or(...people.map((users) => users.full_name))).many()
db.selectFrom("users").select("id").where((t) => { for (const t of list) use(t.users.full_name); return ok }).many()
db.selectFrom("users").select("id").$if(on, (q) => pick(menus.map((q) => q.select("full_name")), q)).many()
db.selectFrom("users").select("id").one().then((user) => user.profile.full_name)
api.update("users", { full_name: "x" })
`
    const { queries, places } = project(code)
    expect(queries).toBe(code)
    expect(places).toEqual([2, 3, 4, 5, 6].map((line) => `queries.ts:${line} #column-names`))
  })

  it("follows a callback inside the callback", () => {
    const { queries } = project(`import { db } from "./db.ts"
db.selectFrom("users").select("id").where(({ users }) => exists(db.selectFrom("posts").select("id").where(({ posts }) => posts.author_id.eq(users.full_name)))).many()
db.selectFrom("users").select("id").$if(on, (q) => q.groupBy("full_name")).many()
`)
    expect(queries).toContain("posts.authorId.eq(users.fullName)")
    expect(queries).toContain('q.groupBy("fullName")')
  })

  it("leaves camelCase() of the app or of another package", () => {
    const code = `import { camelCase } from "lodash-es"
export const label = camelCase("full name") // camelCase()
`
    expect(rewrite({ "a.ts": code }).files["a.ts"]).toBe(code)
    const { files, places } = rewrite({
      "a.ts": `import { sumak } from "sumak"
function camelCase() { return plugin }
sumak({ schema, plugins: [camelCase()] })
`,
    })
    expect(files["a.ts"]).toContain("plugins: [camelCase()]")
    expect(places).toEqual([])
  })

  it("leaves the raw SQL of a constraint", () => {
    const { files } = rewrite({
      "db.ts": db,
      "schema.ts": `import { defineSchema, defineTable, sql, text } from "sumak"
const t = defineTable("t", { room_id: text() }, {
  constraints: { excludes: [{ elements: [{ expr: sql.unsafe("room_id"), operator: "=" }, { expr: "room_id", operator: "=" }] }] },
})
export const schema = defineSchema({ tables: { t } })
`,
    })
    expect(files["schema.ts"]).toContain(
      '[{ expr: sql.unsafe("room_id"), operator: "=" }, { expr: "roomId", operator: "=" }]',
    )
  })

  it("takes the plugin out from between comments", () => {
    const { files } = rewrite({
      "a.ts": `import { audit, camelCase, softDelete, sumak, defineSchema, text } from "sumak"
defineSchema({ tables: { t: { a: text() } } })
sumak({ plugins: [camelCase() /* rows */, audit({ tables: [] })] })
sumak({
  plugins: [audit({ tables: [] }), // times
    camelCase()] })
`,
    })
    expect(files["a.ts"]).toContain("sumak({ plugins: [audit({ tables: [] })] })\n")
    expect(files["a.ts"]).toContain("[audit({ tables: [] }), // times\n] })")
  })

  it("reports the label of an expression that is no column", () => {
    const { messages } = project(`import { db } from "./db.ts"
db.selectFrom("users").select(count().as("user_total")).many()
`)
    expect(messages).toEqual(['the row has "user_total" now; camelCase() made it "userTotal"'])
  })

  it("leaves and reports what may be another thing", () => {
    const { queries, places, messages } = project(`import { db } from "./db.ts"
export const name = (body: Body) => body.full_name
const row = { zip_code: "1" }
await db.raw\`SELECT full_name FROM users\`.many()
db.selectFrom("users").select(({ users }) => ({ user_total: users.id }))
`)
    expect(queries).toContain("body.full_name")
    expect(queries).toContain('{ zip_code: "1" }')
    expect(places).toEqual([
      "queries.ts:2 #column-names",
      "queries.ts:3 #column-names",
      "queries.ts:4 #column-names",
      "queries.ts:5 #column-names",
    ])
    expect(messages[0]).toBe(
      'the column key "full_name" is "fullName" now; rename it if this is the column',
    )
    expect(messages[3]).toBe('the row has "user_total" now; camelCase() made it "userTotal"')
  })

  it("only goes away when no key has an underscore", () => {
    const { files } = rewrite({
      "a.ts": `import { camelCase, defineSchema, integer, sumak } from "sumak"
const schema = defineSchema({ tables: { t: { userId: integer() } } })
sumak({
  schema,
  plugins: [camelCase()],
})
`,
    })
    expect(files["a.ts"]).toBe(`import { defineSchema, integer, sumak } from "sumak"
const schema = defineSchema({ tables: { t: { userId: integer() } } })
sumak({
  schema,
})
`)
  })

  const ddl = 'import { defineSchema, text } from "sumak"\n'
  it.each<[reason: string, extra: Record<string, string>]>([
    ["exactly one defineSchema()", { "b.ts": `${ddl}defineSchema({ tables: {} })\n` }],
    ["does not list camelCase()", { "b.ts": `import { sumak } from "sumak"\nsumak({ schema })\n` }],
    ["kysely", { "b.ts": 'import { Kysely } from "kysely"\n' }],
    [
      "not written out",
      { "schema.ts": `${ddl}export const schema = defineSchema({ tables: { t: { ...base } } })\n` },
    ],
    [
      "the same name in camelCase",
      {
        "schema.ts": `${ddl}export const schema = defineSchema({ tables: { t: { a_b: text(), aB: text() } } })\n`,
      },
    ],
    [
      "has views",
      {
        "schema.ts": `${ddl}export const schema = defineSchema({ tables: { t: { a_b: text() } } }).views(() => ({}))\n`,
      },
    ],
    [
      "has views",
      {
        "schema.ts": `${ddl}const base = defineSchema({ tables: { t: { a_b: text() } } })\nexport const schema = base.views(() => ({}))\n`,
      },
    ],
    ["knex", { "b.ts": 'import knex from "knex"\n' }],
    ["exported again", { "b.ts": '\nexport { camelCase } from "sumak"\n' }],
    [
      "not imported by its name",
      { "b.ts": 'import * as s from "sumak"\ns.sumak({ schema, plugins: [s.camelCase()] })\n' },
    ],
    [
      "outside the plugins",
      { "b.ts": 'import { camelCase } from "sumak"\nexport const extra = [camelCase()]\n' },
    ],
  ])("changes nothing and says why: %s", (reason, extra) => {
    const sources = { "schema.ts": schema, "db.ts": db, ...extra }
    const { files, places, messages } = rewrite(sources)
    expect(files).toEqual(sources)
    expect(places[0]).toMatch(/^(?:b\.ts:2|db\.ts:6) #column-names$/)
    expect(messages[0]).toContain(reason)
  })
})
