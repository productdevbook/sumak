import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { DbError } from "../../../src/errors.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { EngineName, LiveEngine } from "./engines.ts"

const SECRET = "ada@example.com"
const TABLES = [
  "DROP TABLE IF EXISTS de_posts",
  "DROP TABLE IF EXISTS de_users",
  `CREATE TABLE de_users (
    id int NOT NULL,
    email varchar(50) NOT NULL,
    age int,
    CONSTRAINT de_users_pkey PRIMARY KEY (id),
    CONSTRAINT de_users_email_key UNIQUE (email),
    CONSTRAINT de_users_age_check CHECK (age > 0)
  )`,
  `CREATE TABLE de_posts (
    id int NOT NULL PRIMARY KEY,
    author_id int,
    CONSTRAINT de_posts_author_fk FOREIGN KEY (author_id) REFERENCES de_users (id)
  )`,
  `INSERT INTO de_users (id, email, age) VALUES (1, '${SECRET}', 36)`,
  "INSERT INTO de_posts (id, author_id) VALUES (1, 1)",
]

type Said = Record<EngineName, object>
const cases: [string, string, Said][] = [
  [
    "unique",
    `INSERT INTO de_users (id, email) VALUES (2, '${SECRET}')`,
    {
      pg: {
        nativeCode: "23505",
        constraint: "de_users_email_key",
        table: "de_users",
        columns: ["email"],
      },
      mysql: { nativeCode: 1062, constraint: "de_users_email_key", table: "de_users" },
      mariadb: { nativeCode: 1062, constraint: "de_users_email_key" },
      mssql: { nativeCode: 2627, constraint: "de_users_email_key", table: "de_users" },
    },
  ],
  [
    "notNull",
    "INSERT INTO de_users (id, email) VALUES (2, NULL)",
    {
      pg: { nativeCode: "23502", table: "de_users", columns: ["email"] },
      mysql: { nativeCode: 1048, columns: ["email"] },
      mariadb: { nativeCode: 1048, columns: ["email"] },
      mssql: { nativeCode: 515, table: "de_users", columns: ["email"] },
    },
  ],
  [
    "check",
    "INSERT INTO de_users (id, email, age) VALUES (2, 'b', -1)",
    {
      pg: { nativeCode: "23514", constraint: "de_users_age_check", table: "de_users" },
      mysql: { nativeCode: 3819, constraint: "de_users_age_check" },
      mariadb: { nativeCode: 4025, constraint: "de_users_age_check", table: "de_users" },
      mssql: { nativeCode: 547, constraint: "de_users_age_check", table: "de_users" },
    },
  ],
  [
    "foreignKey",
    "INSERT INTO de_posts (id, author_id) VALUES (2, 9)",
    {
      pg: {
        nativeCode: "23503",
        constraint: "de_posts_author_fk",
        table: "de_posts",
        columns: ["author_id"],
      },
      mysql: {
        nativeCode: 1452,
        constraint: "de_posts_author_fk",
        table: "de_posts",
        columns: ["author_id"],
      },
      mariadb: {
        nativeCode: 1452,
        constraint: "de_posts_author_fk",
        table: "de_posts",
        columns: ["author_id"],
      },
      mssql: { nativeCode: 547, constraint: "de_posts_author_fk" },
    },
  ],
  [
    "foreignKey",
    "DELETE FROM de_users WHERE id = 1",
    {
      pg: { nativeCode: "23503", constraint: "de_posts_author_fk", table: "de_posts" },
      mysql: { nativeCode: 1451, constraint: "de_posts_author_fk", table: "de_posts" },
      mariadb: { nativeCode: 1451, constraint: "de_posts_author_fk", table: "de_posts" },
      mssql: { nativeCode: 547, constraint: "de_posts_author_fk", table: "de_posts" },
    },
  ],
  [
    "unknown",
    "DELETE FROM de_missing",
    {
      pg: { nativeCode: "42P01" },
      mysql: { nativeCode: 1146 },
      mariadb: { nativeCode: 1146 },
      mssql: { nativeCode: 208 },
    },
  ],
]

describe.each(enginesOf("pg", "mysql", "mariadb", "mssql"))("DbError on %s", (name) => {
  let live: LiveEngine
  const open = () =>
    sumak({ dialect: live.dialect, driver: live.driver, schema: defineSchema({ tables: {} }) })
  let db: ReturnType<typeof open>

  beforeAll(async () => {
    if (!enabled) return
    live = await openEngine(name, "sumak_live_db_error")
    for (const sql of TABLES) await live.admin(sql)
    db = open()
  })
  afterAll(async () => {
    await live?.close()
  })

  it.skipIf(!enabled).each(cases)("%s: %s", async (kind, sql, said) => {
    const error = await db.executeCompiledNoRows({ sql, params: [] }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ kind, sql, ...said[name] })
    expect((error as DbError).message).not.toContain(SECRET)
  })
})
