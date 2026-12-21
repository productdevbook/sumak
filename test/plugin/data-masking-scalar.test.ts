import Database from "better-sqlite3"
import { beforeAll, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { RawResultNotScopedError } from "../../src/errors.ts"
import { dataMasking } from "../../src/plugin/factories.ts"
import { scalar } from "../../src/query/expression.ts"
import { boolean, integer, json, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { jsonAgg, jsonBuildObject } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), email: text() },
    profiles: {
      id: serial().primaryKey(),
      userId: integer(),
      email: text(),
      contact: json<{ at: string }>(),
      open: boolean(),
    },
  },
})

const raw = new Database(":memory:")
const driver = betterSqlite3Driver(raw as unknown as BetterSqlite3Database)
const contactRule = (value: unknown): unknown =>
  typeof value === "object" && value !== null ? { at: "***" } : `garbled ${String(value)}`
const make = (mask: "partial" | "email" | typeof contactRule) =>
  sumak({
    dialect: sqliteDialect(),
    driver,
    schema,
    plugins: [
      dataMasking({
        rules: [
          { column: "email", mask: "email" },
          { column: "contact", mask },
        ],
      }),
    ],
  })

const contactOf = (db: ReturnType<typeof make>) =>
  db.selectFrom("users").select(({ users }) => ({
    id: users.id,
    info: scalar(
      db
        .selectFrom("profiles")
        .select("contact")
        .where(({ profiles }) => profiles.userId.eq(users.id)),
    ),
  }))

beforeAll(() => {
  raw.exec("CREATE TABLE users (id integer primary key, email text)")
  raw.exec(
    "CREATE TABLE profiles (id integer primary key, userId integer, email text, contact text, open integer)",
  )
  raw.exec("INSERT INTO users VALUES (1, 'alice@example.com'), (2, 'bob@example.com')")
  raw.exec(
    `INSERT INTO profiles VALUES (1, 1, 'work@example.com', '{"at":"alice@example.com"}', 1)`,
  )
})

describe("dataMasking on a one-column scalar subquery", () => {
  it.each(["partial", "email"] as const)("%s leaves a JSON column readable", async (mask) => {
    const flat = await make(mask).selectFrom("profiles").select("contact").many()
    expect(flat).toEqual([{ contact: { at: "alice@example.com" } }])
    expect(await contactOf(make(mask)).many()).toEqual([
      { id: 1, info: { at: "alice@example.com" } },
      { id: 2, info: null },
    ])
  })

  it("gives a rule the decoded value, as a flat select does", async () => {
    const db = make(contactRule)
    expect(await db.selectFrom("profiles").select("contact").many()).toEqual([
      { contact: { at: "***" } },
    ])
    expect((await contactOf(db).first())?.info).toEqual({ at: "***" })
    const streamed = []
    for await (const row of contactOf(db).stream()) streamed.push(row)
    expect(streamed[0]).toEqual({ id: 1, info: { at: "***" } })
  })

  it("leaves a JSON aggregate and object under a configured name whole", async () => {
    const db = make("partial")
    const rows = await db
      .selectFrom("users")
      .select({
        email: scalar(db.selectFrom("users").select(({ users }) => ({ n: jsonAgg(users.id) }))),
        contact: scalar(db.selectFrom("profiles").select({ o: jsonBuildObject({ s: "a@b" }) })),
      })
      .first()
    expect(rows).toEqual({ email: [1, 2], contact: { s: "a@b" } })
  })

  it("still masks a text column and refuses an aggregate of one", async () => {
    const db = make("partial")
    const text = db
      .selectFrom("users")
      .select({ x: scalar(db.selectFrom("profiles").select("email")) })
    expect(await text.first()).toEqual({ x: "wo***@example.com" })
    const aggregate = db.selectFrom("users").select({
      x: scalar(
        db.selectFrom("profiles").select(({ profiles }) => ({ e: jsonAgg(profiles.email) })),
      ),
    })
    await expect(aggregate.many()).rejects.toBeInstanceOf(RawResultNotScopedError)
  })
})

describe("decoding a one-column scalar subquery", () => {
  it("decodes like the column it selects, also one of the outer statement", async () => {
    const db = sumak({ dialect: sqliteDialect(), driver, schema })
    const row = await db
      .selectFrom("profiles")
      .select(({ profiles }) => ({
        open: scalar(db.selectFrom("profiles").select("open")),
        outer: scalar(
          db
            .selectFrom("users")
            .select({ c: profiles.contact })
            .where(({ users }) => users.id.eq(1)),
        ),
      }))
      .one()
    expect(row).toEqual({ open: true, outer: { at: "alice@example.com" } })
  })
})
