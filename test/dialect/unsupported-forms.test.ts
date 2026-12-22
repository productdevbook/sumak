import { readdirSync, readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import type { FeatureKey } from "../../src/dialect/features.ts"
import { FEATURES, unsupportedFeature, unsupportedForm } from "../../src/dialect/features.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { tx } from "../../src/ns/tx.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: { users: { id: integer().primaryKey(), name: text() } },
})

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  mariadb: mysqlDialect({ flavor: "mariadb" }),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
}
type Name = keyof typeof dialects

// Typed as PostgreSQL, so each statement reaches the printer of the dialect under test.
const on = (name: Name) => sumak({ dialect: dialects[name] as unknown as Dialect<"pg">, schema })
type Db = ReturnType<typeof on>
type Replacing = { orReplace(): { toSQL(): unknown } }

function refused(name: Name, run: (db: Db) => unknown): UnsupportedDialectFeatureError {
  try {
    run(on(name))
  } catch (error) {
    expect(error).toBeInstanceOf(UnsupportedDialectFeatureError)
    return error as UnsupportedDialectFeatureError
  }
  throw new Error(`${name} printed the statement`)
}

describe("a refused feature of FEATURES", () => {
  const cases: [Name, string, FeatureKey, (db: Db) => unknown][] = [
    [
      "sqlite",
      "COMMIT AND CHAIN",
      "TX_COMMIT_CHAIN",
      (db) => db.compile(tx.commit({ chain: true })),
    ],
    [
      "mssql",
      "ROLLBACK AND CHAIN",
      "TX_ROLLBACK_CHAIN",
      (db) => db.compile(tx.rollback({ chain: true })),
    ],
    [
      "mssql",
      "RELEASE SAVEPOINT",
      "TX_RELEASE_SAVEPOINT",
      (db) => db.compile(tx.releaseSavepoint("s")),
    ],
    [
      "mariadb",
      "START TRANSACTION ISOLATION LEVEL",
      "TX_ISOLATION_INLINE",
      (db) => db.compile(tx.begin({ isolation: "SERIALIZABLE" })),
    ],
    [
      "mssql",
      "BEGIN TRANSACTION ISOLATION LEVEL",
      "TX_ISOLATION_INLINE",
      (db) => db.compile(tx.begin({ isolation: "SERIALIZABLE" })),
    ],
    [
      "mysql",
      "SNAPSHOT isolation",
      "TX_SNAPSHOT_ISOLATION",
      (db) => db.compile(tx.setTransaction({ isolation: "SNAPSHOT" })),
    ],
    [
      "mssql",
      "DROP TABLE ... CASCADE",
      "CASCADE_DROP",
      (db) => compileDDL(db, ddl(db).dropTable("t").cascade().build()),
    ],
    [
      "mysql",
      "DROP VIEW ... CASCADE",
      "CASCADE_DROP",
      (db) => compileDDL(db, ddl(db).dropView("v").cascade().build()),
    ],
    [
      "sqlite",
      "TRUNCATE TABLE",
      "TRUNCATE_TABLE",
      (db) => compileDDL(db, ddl(db).truncateTable("t").build()),
    ],
    [
      "mariadb",
      "TRUNCATE ... RESTART IDENTITY",
      "TRUNCATE_PG_OPTIONS",
      (db) => compileDDL(db, ddl(db).truncateTable("t").restartIdentity().build()),
    ],
    [
      "mssql",
      "CREATE TABLE IF NOT EXISTS",
      "IF_NOT_EXISTS_TABLE",
      (db) =>
        compileDDL(db, ddl(db).createTable("t").ifNotExists().addColumn("id", "integer").build()),
    ],
  ]

  it.each(cases)("%s: %s holds the hint and the engines of %s", (name, form, key, run) => {
    const error = refused(name, run)
    const { hint, since } = FEATURES[key]
    const engines = Object.keys(since).filter((e) => e !== name)
    expect(error.feature).toBe(form)
    expect(error.dialect).toBe(name)
    expect(error.alternatives).toEqual(engines)
    const last = engines.at(-1)!
    const list = engines.length === 1 ? last : `${engines.slice(0, -1).join(", ")} or ${last}`
    expect(error.message).toBe(
      `${form} is not supported in ${name} ${dialects[name].version.raw}. ${hint} Run on ${list}.`,
    )
  })

  it("names the version when the engine has the feature later", () => {
    expect(unsupportedFeature(pgDialect(), "MERGE_RETURNING", "RETURNING on MERGE").message).toBe(
      `RETURNING on MERGE needs PostgreSQL 17 or later; this dialect is 15. ${FEATURES.MERGE_RETURNING.hint}`,
    )
  })
})

describe("a hint that fits each form of its feature", () => {
  it("INSERT OR REPLACE is not told to do nothing", () => {
    for (const name of ["pg", "mysql", "mssql"] as const) {
      const { message } = refused(name, (db) =>
        (db.insertInto("users").values({ id: 1 }) as unknown as Replacing).orReplace().toSQL(),
      )
      expect(message).toContain("INSERT OR REPLACE")
      expect(message).toContain("`.doUpdate()` for REPLACE")
    }
  })

  it("IS DISTINCT FROM is not told to test for equality", () => {
    const { message } = refused("mssql", (db) =>
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.name.distinctFrom("a"))
        .toSQL(),
    )
    expect(message).toMatch(
      /^IS DISTINCT FROM is not supported .* for IS NOT DISTINCT FROM\. Run on/,
    )
  })
})

describe("a refused form outside FEATURES", () => {
  const cases: [Name, string, string[], (db: Db) => unknown][] = [
    [
      "sqlite",
      "BEGIN ISOLATION LEVEL (a SQLite transaction is always SERIALIZABLE; leave the level out)",
      ["pg"],
      (db) => db.compile(tx.begin({ isolation: "SERIALIZABLE" })),
    ],
    [
      "mssql",
      "UNIQUE NULLS NOT DISTINCT",
      ["pg"],
      (db) =>
        compileDDL(
          db,
          ddl(db)
            .createTable("t")
            .addColumn("id", "integer", (c) => c.unique({ nullsNotDistinct: true }))
            .build(),
        ),
    ],
    [
      "mssql",
      "OFFSET/FETCH requires ORDER BY",
      ["pg", "mysql", "mariadb", "sqlite"],
      (db) => db.selectFrom("users").select("id").offset(5).toSQL(),
    ],
    [
      "mysql",
      "NULLS FIRST/LAST on an expression in a SELECT DISTINCT",
      ["pg", "mariadb", "sqlite"],
      (db) =>
        db
          .selectFrom("users")
          .select("name")
          .distinct()
          .orderBy(({ users }) => users.id.add(1).asc().nullsLast())
          .toSQL(),
    ],
  ]

  it.each(cases)("%s: %s names the engines that have it", (name, form, engines, run) => {
    const error = refused(name, run)
    expect(error.message).toContain(form)
    expect([...error.alternatives].sort()).toEqual([...engines].sort())
    expect(error.message).toMatch(/ is not supported in \w+\. Run on [a-z, ]+\.$/)
  })

  it("leaves the engine itself out, and says nothing when no engine has the form", () => {
    expect(unsupportedForm("mysql", "a form", ["pg", "mysql"]).message).toBe(
      "a form is not supported in mysql. Run on pg.",
    )
    const none = unsupportedForm("mysql", "a form")
    expect(none.message).toBe("a form is not supported in mysql")
    expect(none.alternatives).toEqual([])
  })
})

describe("the source", () => {
  it("creates the error in one file, so no refusal is without its alternatives", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" })
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => path.endsWith(".ts"))
      .filter((path) =>
        readFileSync(`src/${path}`, "utf8").includes("new UnsupportedDialectFeatureError("),
      )
    expect(files).toEqual(["dialect/features.ts"])
  })
})
