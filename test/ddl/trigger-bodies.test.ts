import { describe, expect, it } from "vitest"

import { compileDDL } from "../../src/builder/ddl/db.ts"
import { createTrigger, dropTrigger } from "../../src/builder/ddl/trigger.ts"
import type { CreateTriggerBuilder } from "../../src/builder/ddl/trigger.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { InvalidDdlError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { sql } from "../../src/query/sql.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({ tables: {} })
const mariadb = (version?: string) =>
  mysqlDialect({ flavor: "mariadb", ...(version === undefined ? {} : { version }) })
const print = (dialect: Dialect, trigger: CreateTriggerBuilder): string =>
  compileDDL(sumak({ dialect, schema }), trigger.build()).sql

const touch = createTrigger("posts_touch")
  .on("posts")
  .after("INSERT")
  .body({
    mysql: sql`UPDATE users SET posts = posts + 1 WHERE id = NEW.user_id`,
    sqlite: sql`UPDATE users SET posts = posts + 1 WHERE id = NEW.user_id`,
    mssql: sql`UPDATE users SET posts = posts + 1 WHERE id IN (SELECT user_id FROM inserted)`,
  })

describe("CREATE TRIGGER with a body", () => {
  it("prints the statements between BEGIN and END", () => {
    expect(print(sqliteDialect(), touch)).toBe(
      'CREATE TRIGGER "posts_touch" AFTER INSERT ON "posts" FOR EACH ROW\nBEGIN\nUPDATE users SET posts = posts + 1 WHERE id = NEW.user_id;\nEND',
    )
    expect(print(mysqlDialect(), touch)).toBe(
      "CREATE TRIGGER `posts_touch` AFTER INSERT ON `posts` FOR EACH ROW\nBEGIN\nUPDATE users SET posts = posts + 1 WHERE id = NEW.user_id;\nEND",
    )
    expect(print(mssqlDialect(), touch)).toBe(
      "CREATE TRIGGER [posts_touch] ON [posts] AFTER INSERT AS\nBEGIN\nUPDATE users SET posts = posts + 1 WHERE id IN (SELECT user_id FROM inserted);\nEND",
    )
  })

  it("gives MariaDB its own text, or that of MySQL", () => {
    expect(print(mariadb(), touch)).toBe(print(mysqlDialect(), touch))
    const own = touch.body({ mysql: sql`SET @a = 1`, mariadb: sql`SET @b = 1` })
    expect(print(mariadb(), own)).toContain("SET @b = 1;")
    expect(print(mysqlDialect(), own)).toContain("SET @a = 1;")
  })

  it("prints the function on PostgreSQL and the body elsewhere, from one trigger", () => {
    const both = touch.executeFunction("touch_posts")
    expect(print(pgDialect(), both)).toBe(
      'CREATE TRIGGER "posts_touch" AFTER INSERT ON "posts" FOR EACH ROW EXECUTE FUNCTION "touch_posts"()',
    )
    expect(print(sqliteDialect(), both)).toBe(print(sqliteDialect(), touch))
  })

  it("takes several statements, and ends each before a comment", () => {
    const t = touch.body({
      sqlite: [sql`DELETE FROM a -- all; of them`, sql`DELETE FROM b;`, sql`SELECT 'x;' /* c */`],
    })
    expect(print(sqliteDialect(), t)).toContain(
      "BEGIN\nDELETE FROM a; -- all; of them\nDELETE FROM b;\nSELECT 'x;'; /* c */\nEND",
    )
  })

  it("quotes the names a template refers to and writes a literal", () => {
    const t = touch.body({ sqlite: sql`INSERT INTO ${sql.ref("log")} VALUES (${sql.lit("it's")})` })
    expect(print(sqliteDialect(), t)).toContain(`INSERT INTO "log" VALUES ('it''s');`)
  })

  it("prints UPDATE OF and WHEN on SQLite", () => {
    const t = createTrigger("t")
      .on("posts")
      .before("UPDATE", "title", "body")
      .when(sql<boolean>`NEW.title <> OLD.title`)
      .body({ sqlite: sql`SELECT RAISE(ABORT, 'no')` })
    expect(print(sqliteDialect(), t)).toBe(
      'CREATE TRIGGER "t" BEFORE UPDATE OF "title", "body" ON "posts" FOR EACH ROW WHEN (NEW.title <> OLD.title)\nBEGIN\nSELECT RAISE(ABORT, \'no\');\nEND',
    )
  })

  it("prints several events and the schema on SQL Server", () => {
    const t = createTrigger("t")
      .on("posts", "blog")
      .after("INSERT")
      .withEvents(["INSERT", "UPDATE", "DELETE"])
      .orReplace()
      .body({ mssql: sql`SET NOCOUNT ON` })
    expect(print(mssqlDialect(), t)).toBe(
      "CREATE OR ALTER TRIGGER [blog].[t] ON [blog].[posts] AFTER INSERT, UPDATE, DELETE AS\nBEGIN\nSET NOCOUNT ON;\nEND",
    )
  })

  it("prints OR REPLACE on MariaDB, and the lists it has from 12.0", () => {
    const t = createTrigger("t")
      .on("posts")
      .before("INSERT")
      .withEvents(["INSERT", "UPDATE"], { updateOf: ["title"] })
      .orReplace()
      .body({ mysql: sql`SET NEW.title = TRIM(NEW.title)` })
    expect(print(mariadb("12.3"), t)).toBe(
      "CREATE OR REPLACE TRIGGER `t` BEFORE INSERT OR UPDATE OF `title` ON `posts` FOR EACH ROW\nBEGIN\nSET NEW.title = TRIM(NEW.title);\nEND",
    )
    expect(() => print(mariadb("11.8"), t)).toThrow("one trigger for several events")
  })
})

describe("what a database lacks", () => {
  const all = {
    mysql: sql`SET @a = 1`,
    sqlite: sql`SELECT 1`,
    mssql: sql`SELECT 1`,
  }
  const base = createTrigger("t").on("posts").after("UPDATE").body(all)
  const dialects = { mysql: mysqlDialect(), sqlite: sqliteDialect(), mssql: mssqlDialect() }

  it.each<[string, CreateTriggerBuilder, (keyof typeof dialects)[]]>([
    ["several events", base.withEvents(["INSERT", "UPDATE"]), ["mysql", "sqlite"]],
    ["UPDATE OF", base.after("UPDATE", "title"), ["mysql", "mssql"]],
    ["WHEN", base.when(sql<boolean>`1 = 1`), ["mysql", "mssql"]],
    ["BEFORE", base.before("UPDATE"), ["mssql"]],
    ["INSTEAD OF", base.insteadOf("UPDATE"), ["mysql"]],
    ["FOR EACH STATEMENT", base.forEachStatement(), ["mysql", "sqlite"]],
    ["OR REPLACE", base.orReplace(), ["mysql", "sqlite"]],
    ["TRUNCATE", base.after("TRUNCATE"), ["mysql", "sqlite", "mssql"]],
    ["DEFERRABLE", base.deferrable(), ["mysql", "sqlite", "mssql"]],
  ])("refuses %s", (_name, trigger, refusing) => {
    for (const [name, dialect] of Object.entries(dialects)) {
      if (refusing.includes(name as keyof typeof dialects)) {
        expect(() => print(dialect, trigger), name).toThrow(UnsupportedDialectFeatureError)
      } else expect(() => print(dialect, trigger), name).not.toThrow()
    }
  })

  it("names the body that is missing", () => {
    const t = createTrigger("t")
      .on("posts")
      .after("UPDATE")
      .body({ mysql: sql`SET @a = 1` })
    expect(() => print(sqliteDialect(), t)).toThrow(
      'CREATE TRIGGER "t": sqlite runs the statements of the trigger itself; add .body({ sqlite: sql`…` }).',
    )
    expect(() => print(pgDialect(), t)).toThrow(".executeFunction(name) is required")
  })

  it("refuses a bound value and an empty statement", () => {
    const bound = base.body({ sqlite: sql`DELETE FROM a WHERE id = ${5}` })
    expect(() => print(sqliteDialect(), bound)).toThrow(InvalidDdlError)
    expect(() => print(sqliteDialect(), bound)).toThrow("it binds a value")
    const empty = base.body({ sqlite: [sql`SELECT 1`, sql` -- nothing`] })
    expect(() => print(sqliteDialect(), empty)).toThrow("a statement of its body is empty")
  })
})

describe("DROP TRIGGER", () => {
  it("names the schema of the trigger and not its table", () => {
    const drop = dropTrigger("t").on("posts", "blog").ifExists().build()
    const db = (dialect: Dialect) => sumak({ dialect, schema })
    expect(compileDDL(db(mssqlDialect()), drop).sql).toBe("DROP TRIGGER IF EXISTS [blog].[t]")
    expect(compileDDL(db(mysqlDialect()), drop).sql).toBe("DROP TRIGGER IF EXISTS `blog`.`t`")
    expect(compileDDL(db(pgDialect()), drop).sql).toBe(
      'DROP TRIGGER IF EXISTS "t" ON "blog"."posts"',
    )
  })
})
