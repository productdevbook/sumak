import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import * as pg from "../../src/query/functions-pg.ts"
import { values } from "../../src/query/sources.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, json, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey().name("user_id"),
      fullName: text().notNull().name("full_name"),
      doc: json().name("doc_json"),
      age: integer(),
    },
    posts: { id: serial().primaryKey(), authorId: integer().name("author_id") },
  },
})

const mysql = sumak({ dialect: mysqlDialect(), schema })
const maria = sumak({ dialect: mysqlDialect({ flavor: "mariadb" }), schema })
const maria114 = sumak({ dialect: mysqlDialect({ flavor: "mariadb", version: "11.4" }), schema })
const maria118 = sumak({ dialect: mysqlDialect({ flavor: "mariadb", version: "11.8" }), schema })
const maria130 = sumak({ dialect: mysqlDialect({ flavor: "mariadb", version: "13.0" }), schema })
const maria131 = sumak({ dialect: mysqlDialect({ flavor: "mariadb", version: "13.1" }), schema })

// The helpers take any of the instances: this file is about the SQL, typed-since.test.ts is about the types.
type AnyDb = any

const refused = (run: () => unknown): UnsupportedDialectFeatureError => {
  try {
    run()
  } catch (err) {
    expect(err).toBeInstanceOf(UnsupportedDialectFeatureError)
    return err as UnsupportedDialectFeatureError
  }
  throw new Error("expected UnsupportedDialectFeatureError")
}

describe("MariaDB: RETURNING", () => {
  const insert = (db: AnyDb) =>
    db.insertInto("users").values({ fullName: "A" }).returning("id", "fullName").toSQL()

  it("INSERT ... RETURNING prints, and MySQL refuses it", () => {
    expect(insert(maria)).toEqual({
      sql: "INSERT INTO `users` (`full_name`) VALUES (?) RETURNING `user_id` AS `id`, `full_name` AS `fullName`",
      params: ["A"],
    })
    const e = refused(() => insert(mysql))
    expect(e.message).toContain("RETURNING is not supported in mysql 8.4.")
    expect(e.alternatives).toEqual(["pg", "mariadb", "sqlite"])
  })

  it("DELETE ... RETURNING prints from 10.11", () => {
    expect(
      maria
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .returning("id")
        .toSQL(),
    ).toEqual({
      sql: "DELETE FROM `users` WHERE (`user_id` = ?) RETURNING `user_id` AS `id`",
      params: [1],
    })
  })

  it("UPDATE ... RETURNING needs 13.0", () => {
    const update = (db: AnyDb) =>
      db
        .update("users")
        .set({ fullName: "B" })
        .where(({ users }: AnyDb) => users.id.eq(1))
        .returning("id", "fullName")
        .toSQL()
    expect(update(maria130)).toEqual({
      sql: "UPDATE `users` SET `full_name` = ? WHERE (`user_id` = ?) RETURNING `user_id` AS `id`, `full_name` AS `fullName`",
      params: ["B", 1],
    })
    for (const db of [maria, maria114, maria118]) {
      const e = refused(() => update(db))
      expect(e.message).toMatch(
        /^RETURNING on UPDATE needs MariaDB 13\.0 or later; this dialect is /,
      )
      expect(e.since).toBe("13.0")
      expect(e.dialect).toBe("mariadb")
    }
  })
})

describe("MariaDB: locking", () => {
  const share = (db: AnyDb, extra: object = {}) =>
    db
      .selectFrom("users")
      .select("id")
      .lock({ mode: "share", ...extra })
      .toSQL().sql

  it("FOR SHARE is LOCK IN SHARE MODE, with the modifiers MariaDB takes after it", () => {
    expect(share(mysql)).toBe("SELECT `user_id` AS `id` FROM `users` FOR SHARE")
    expect(share(maria)).toBe("SELECT `user_id` AS `id` FROM `users` LOCK IN SHARE MODE")
    expect(share(maria, { noWait: true })).toBe(
      "SELECT `user_id` AS `id` FROM `users` LOCK IN SHARE MODE NOWAIT",
    )
    expect(share(maria, { skipLocked: true })).toBe(
      "SELECT `user_id` AS `id` FROM `users` LOCK IN SHARE MODE SKIP LOCKED",
    )
  })

  it("FOR UPDATE is the same on both", () => {
    const update = (db: AnyDb) =>
      db.selectFrom("users").select("id").lock({ mode: "update", skipLocked: true }).toSQL().sql
    expect(update(maria)).toBe(update(mysql))
    expect(update(maria)).toBe("SELECT `user_id` AS `id` FROM `users` FOR UPDATE SKIP LOCKED")
  })
})

describe("a VALUES table", () => {
  const table = (db: AnyDb) =>
    db
      .selectFrom(
        values("v", [
          { a: 1, b: "x" },
          { a: 2, b: "y" },
        ]),
      )
      .select("a", "b")
      .toSQL()

  it("MySQL needs ROW", () => {
    expect(table(mysql)).toEqual({
      sql: "SELECT `a`, `b` FROM (VALUES ROW(?, ?), ROW(?, ?)) AS `v` (`a`, `b`)",
      params: [1, "x", 2, "y"],
    })
  })

  it("MariaDB takes no ROW, and a column list from 11.8", () => {
    for (const db of [maria118, maria130]) {
      expect(table(db)).toEqual({
        sql: "SELECT `a`, `b` FROM (VALUES (?, ?), (?, ?)) AS `v` (`a`, `b`)",
        params: [1, "x", 2, "y"],
      })
    }
  })

  it("MariaDB before 11.8 names the columns in a UNION ALL of SELECTs", () => {
    for (const db of [maria, maria114]) {
      expect(table(db)).toEqual({
        sql: "SELECT `a`, `b` FROM (SELECT ? AS `a`, ? AS `b` UNION ALL SELECT ?, ?) AS `v`",
        params: [1, "x", 2, "y"],
      })
    }
  })
})

describe("what MariaDB does not have", () => {
  it("CAST(... AS JSON) is refused with a way forward, MySQL prints it", () => {
    const cast = (db: AnyDb) =>
      db
        .selectFrom("users")
        .select(({ users }: AnyDb) => ({ j: users.fullName.cast("json") }))
        .toSQL().sql
    expect(cast(mysql)).toBe("SELECT CAST(`full_name` AS JSON) AS `j` FROM `users`")
    for (const [db, version] of [
      [maria, "10.11"],
      [maria131, "13.1"],
    ] as const) {
      expect(refused(() => cast(db)).message).toBe(
        `CAST(… AS JSON) is not supported in mariadb ${version}. Bind the value with sql.json(), or write it to a json column. Run on pg, mysql, sqlite or mssql.`,
      )
    }
  })

  it("ANY_VALUE, REGEXP_LIKE and GROUPING() are refused at every version", () => {
    const anyValue = (db: AnyDb) =>
      db
        .selectFrom("users")
        .select(({ users }: AnyDb) => ({ x: pg.anyValue(users.age) }))
        .toSQL()
    const regexp = (db: AnyDb) =>
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }: AnyDb) => pg.regexpLike(users.fullName, "^a"))
        .toSQL()
    const grouping = (db: AnyDb) =>
      db
        .selectFrom("users")
        .select(() => ({ g: pg.grouping(sql`age`) }))
        .toSQL()
    for (const run of [anyValue, regexp, grouping]) {
      expect(() => run(mysql)).not.toThrow()
      for (const db of [maria, maria131]) expect(() => run(db)).toThrow(/not supported in mariadb/)
    }
    expect(refused(() => anyValue(maria)).message).toContain(
      "ANY_VALUE is not supported in mariadb",
    )
  })

  it("LATERAL joins are refused, MySQL prints them", () => {
    const lateral = (db: AnyDb) =>
      db
        .selectFrom("users")
        .leftJoinLateral(
          ({ users }: AnyDb) =>
            db
              .selectFrom("posts")
              .select("id")
              .where(({ posts }: AnyDb) => posts.authorId.eq(users.id))
              .as("latest"),
          () => sql<boolean>`true`,
        )
        .select(({ users }: AnyDb) => ({ id: users.id }))
        .toSQL().sql
    expect(lateral(mysql)).toContain("LEFT JOIN LATERAL")
    expect(refused(() => lateral(maria)).message).toContain(
      "LATERAL JOIN is not supported in mariadb 10.11.",
    )
  })

  it("the -> operators exist from 13.1", () => {
    const arrow = (db: AnyDb) =>
      db
        .selectFrom("users")
        .select(({ users }: AnyDb) => ({ v: users.doc.at("a") }))
        .toSQL().sql
    expect(arrow(mysql)).toBe("SELECT `doc_json`->'$.\"a\"' AS `v` FROM `users`")
    expect(arrow(maria131)).toBe(arrow(mysql))
    expect(refused(() => arrow(maria)).message).toContain(
      "needs MariaDB 13.1 or later; this dialect is 10.11.",
    )
  })

  it("JSON_QUERY exists on MariaDB, not on MySQL", () => {
    const query = (db: AnyDb) =>
      db
        .selectFrom("users")
        .select(({ users }: AnyDb) => ({ v: pg.jsonQuery(users.doc, "$.a") }))
        .toSQL().sql
    expect(query(maria)).toContain("JSON_QUERY(")
    expect(() => query(mysql)).toThrow(/JSON_QUERY function is not supported in mysql 8\.4/)
  })

  it("JSON_VALUE ... RETURNING is MySQL only", () => {
    const value = (db: AnyDb) =>
      db
        .selectFrom("users")
        .select(({ users }: AnyDb) => ({
          v: pg.jsonValue(users.doc, "$.a", { returning: "SIGNED" }),
        }))
        .toSQL().sql
    expect(value(mysql)).toContain("RETURNING SIGNED")
    expect(() => value(maria)).toThrow(/not supported in mariadb/)
  })

  it("EXPLAIN ANALYZE is MySQL only, EXPLAIN FORMAT=JSON both", () => {
    const explain = (db: AnyDb, options: object) =>
      db.selectFrom("users").select("id").explain(options).toSQL().sql
    expect(explain(mysql, { analyze: true })).toBe(
      "EXPLAIN ANALYZE SELECT `user_id` AS `id` FROM `users`",
    )
    expect(() => explain(maria, { analyze: true })).toThrow(
      /EXPLAIN ANALYZE is not supported in mariadb/,
    )
    expect(explain(maria, { format: "JSON" })).toBe(
      "EXPLAIN FORMAT=JSON SELECT `user_id` AS `id` FROM `users`",
    )
  })

  it("WITH in front of UPDATE needs 13.0", () => {
    const update = (db: AnyDb) =>
      db
        .update("users")
        .with("ids", db.selectFrom("posts").select("authorId"))
        .set({ age: 1 })
        .where(({ users }: AnyDb) => users.id.eq(1))
        .toSQL().sql
    expect(update(maria130)).toContain("WITH `ids` AS")
    expect(update(mysql)).toContain("WITH `ids` AS")
    expect(refused(() => update(maria)).message).toContain(
      "WITH in front of UPDATE or DELETE needs MariaDB 13.0 or later",
    )
  })

  it("an index on an expression is MySQL only", () => {
    expect(maria.dialect.supports("INDEX_EXPRESSIONS")).toBe(false)
    expect(mysql.dialect.supports("INDEX_EXPRESSIONS")).toBe(true)
  })
})

describe("MariaDB keeps what it shares with MySQL", () => {
  it("prints the same SQL for a join and an upsert", () => {
    const run = (db: AnyDb) =>
      db
        .selectFrom("users")
        .innerJoin("posts", ({ users, posts }: AnyDb) => posts.authorId.eq(users.id))
        .select("fullName")
        .where(({ users }: AnyDb) => users.age.gt(18))
        .toSQL()
    expect(run(maria)).toEqual(run(mysql))
    const upsert = (db: AnyDb) =>
      db
        .insertInto("users")
        .values({ fullName: "A", age: 1 })
        .onConflict(["id"])
        .doUpdate({ age: 2 })
        .toSQL().sql
    expect(upsert(maria)).toBe(upsert(mysql))
  })
})
