import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidConfigError, ValidationError } from "../../src/errors.ts"
import { placeholder } from "../../src/index.ts"
import { validators } from "../../src/plugin/validators.ts"
import { sql } from "../../src/query/sql.ts"
import {
  bigint,
  boolean,
  integer,
  jsonb,
  numeric,
  serial,
  text,
  timestamp,
  uuid,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { insertSchema } from "../../src/validate.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      nickName: varchar(3).notNull(),
      role: text().oneOf(["admin", "member"]),
      age: integer(),
      visits: bigint(),
      balance: numeric(),
      active: boolean(),
      joinedAt: timestamp(),
      token: uuid().$defaultFn(() => "0b1e2f34-5678-4abc-8def-0123456789ab"),
      data: jsonb(),
      tags: text().array(),
    },
    posts: { id: serial().primaryKey(), title: varchar(3).notNull() },
  },
})

const db = sumak({ dialect: pgDialect(), schema, plugins: [validators({ users: true })] })
const insert = insertSchema(schema, "users")["~standard"]

const REFUSED: Record<string, unknown> = {
  id: 1.5,
  nickName: "long",
  role: "root",
  age: 2 ** 31,
  visits: "9223372036854775808",
  balance: "a lot",
  active: 1,
  joinedAt: "2026-01-02T03:04:05",
  token: "x",
  data: 1n,
  tags: [1],
}

const thrown = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

describe("validators({ table: true })", () => {
  it.each(Object.entries(REFUSED))(
    "rejects the literal of %s that insertSchema rejects",
    (column, value) => {
      const row = { nickName: "ann", [column]: value }
      const issues = insert.validate(row).issues!
      expect(issues.map((i) => i.path)).toEqual([[column]])

      const inserting = thrown(() =>
        db
          .insertInto("users")
          .values(row as never)
          .toSQL(),
      )
      expect(inserting).toBeInstanceOf(ValidationError)
      expect(inserting).toMatchObject({
        table: "users",
        column,
        message: `users.${issues[0]!.message}`,
      })
      expect(inserting).not.toHaveProperty("value")
      const updating = thrown(() =>
        db
          .update("users")
          .set({ [column]: value } as never)
          .allRows()
          .toSQL(),
      )
      expect(updating).toBeInstanceOf(ValidationError)
    },
  )

  it("rejects null for a column that is not nullable", () => {
    const row = { nickName: null } as never
    expect(() => db.insertInto("users").values(row).toSQL()).toThrow(
      "users.nickName: must not be null",
    )
    expect(db.insertInto("users").values({ nickName: "ann", age: null }).toSQL().params).toContain(
      null,
    )
  })

  it("checks every row", () => {
    expect(() =>
      db
        .insertInto("users")
        .values([{ nickName: "ann" }, { nickName: "robert" }])
        .toSQL(),
    ).toThrow(ValidationError)
  })

  it("compiles valid rows as they are, on every dialect", () => {
    const row = { nickName: "ann", age: 3 }
    const at = (dialect: Parameters<typeof sumak>[0]["dialect"]) =>
      sumak({ dialect, schema, plugins: [validators({ posts: true })] })
        .insertInto("posts")
        .values({ title: "abc" })
        .toSQL()
    expect(at(pgDialect())).toMatchObject({
      sql: 'INSERT INTO "posts" ("title") VALUES ($1)',
      params: ["abc"],
    })
    expect(at(mysqlDialect())).toMatchObject({ sql: "INSERT INTO `posts` (`title`) VALUES (?)" })
    expect(at(sqliteDialect())).toMatchObject({ sql: 'INSERT INTO "posts" ("title") VALUES (?)' })
    expect(at(mssqlDialect())).toMatchObject({
      sql: "INSERT INTO [posts] ([title]) VALUES (@p0)",
    })
    expect(db.insertInto("users").values(row).toSQL().params).toEqual([
      "ann",
      3,
      "0b1e2f34-5678-4abc-8def-0123456789ab",
    ])
  })

  it("looks for neither missing nor unknown columns", () => {
    expect(() =>
      db
        .insertInto("users")
        .values({ age: 1 } as never)
        .toSQL(),
    ).not.toThrow()
  })

  it("leaves expressions, placeholders and late defaults alone", () => {
    expect(() =>
      db
        .insertInto("users")
        .values({ nickName: sql<string>`upper('x')` })
        .toSQL(),
    ).not.toThrow()
    const add = db
      .insertInto("users")
      .values({ nickName: placeholder("nick") })
      .toCompiled<{ nick: string }>()
    expect(add({ nick: "ann" }).params[0]).toBe("ann")
  })

  it("leaves a table it does not list alone, and mixes with functions", () => {
    expect(() => db.insertInto("posts").values({ title: "long title" }).toSQL()).not.toThrow()
    const mixed = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [validators({ users: true, posts: { title: (v) => v !== "x" || "no x" } })],
    })
    expect(() => mixed.insertInto("posts").values({ title: "x" }).toSQL()).toThrow(
      "posts.title: no x",
    )
    expect(() => mixed.insertInto("users").values({ nickName: "robert" }).toSQL()).toThrow(
      "users.nickName: must be a string of at most 3 characters",
    )
  })

  it("throws at sumak() for a table the schema does not have", () => {
    expect(() =>
      sumak({ dialect: pgDialect(), schema, plugins: [validators({ nobody: true })] }),
    ).toThrow(InvalidConfigError)
  })
})
