import type { PGlite } from "@electric-sql/pglite"
import { beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { DbError } from "../../src/errors.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { rejection } from "../helpers/errors.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    de_users: {
      id: integer().primaryKey(),
      userName: text().notNull(),
      age: integer(),
    },
    de_posts: { id: integer().primaryKey(), authorId: integer() },
  },
})
const open = (pg: PGlite) => sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
let db: ReturnType<typeof open>

beforeAll(async () => {
  const pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE de_users (
      id int PRIMARY KEY,
      user_name text NOT NULL CONSTRAINT de_users_name_key UNIQUE,
      age int CONSTRAINT de_users_age_check CHECK (age > 0)
    );
    CREATE TABLE de_posts (
      id int PRIMARY KEY,
      author_id int CONSTRAINT de_posts_author_fk REFERENCES de_users (id)
    );
    INSERT INTO de_users VALUES (1, 'ada', 36);
    INSERT INTO de_posts VALUES (1, 1)
  `)
  db = open(pg)
})

const add = (id: number, userName: string, age?: number) =>
  db
    .insertInto("de_users")
    .values({ id, userName, ...(age === undefined ? {} : { age }) })
    .exec()

describe("errors of a real PostgreSQL", () => {
  const cases: [string, () => Promise<unknown>, object][] = [
    [
      "unique",
      () => add(2, "ada"),
      {
        kind: "unique",
        nativeCode: "23505",
        constraint: "de_users_name_key",
        table: "de_users",
        columns: ["userName"],
        message:
          'unique constraint violated (constraint "de_users_name_key", table "de_users", code 23505)',
      },
    ],
    [
      "primary key",
      () => add(1, "bob"),
      { kind: "unique", constraint: "de_users_pkey", columns: ["id"] },
    ],
    [
      "not null",
      () => add(2, null as never),
      { kind: "notNull", nativeCode: "23502", table: "de_users", columns: ["userName"] },
    ],
    [
      "check",
      () => add(2, "bob", -1),
      { kind: "check", nativeCode: "23514", constraint: "de_users_age_check", table: "de_users" },
    ],
    [
      "foreign key",
      () => db.insertInto("de_posts").values({ id: 2, authorId: 9 }).exec(),
      {
        kind: "foreignKey",
        nativeCode: "23503",
        constraint: "de_posts_author_fk",
        table: "de_posts",
        columns: ["authorId"],
      },
    ],
    [
      "a referenced row",
      () =>
        db
          .deleteFrom("de_users")
          .where(({ de_users }) => de_users.id.eq(1))
          .exec(),
      { kind: "foreignKey", constraint: "de_posts_author_fk", table: "de_posts" },
    ],
    [
      "no such table",
      () => db.executeCompiled({ sql: "SELECT * FROM de_missing", params: [] }),
      { kind: "unknown", nativeCode: "42P01", message: "database error (code 42P01)" },
    ],
  ]

  it.each(cases)("%s", async (_name, run, said) => {
    const error = await rejection(run())
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ dialect: "pg", ...said })
    expect((error as DbError).cause).toBeInstanceOf(Error)
  })

  it("a serialization failure told by the server ends the transaction", async () => {
    const error = await rejection(
      db.transaction(async (trx) => {
        await trx
          .executeCompiledNoRows({
            sql: "DO $$ BEGIN RAISE EXCEPTION 'retry' USING ERRCODE = '40001'; END $$",
            params: [],
          })
          .catch(() => {})
      }),
    )
    expect(error).toMatchObject({ kind: "serialization" })
    expect(await db.selectFrom("de_users").select("id").many()).toEqual([{ id: 1 }])
  })
})
