import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { doctor } from "../../src/cli/commands/doctor.ts"
import type { CliEnvironment } from "../../src/cli/config.ts"
import { openContext } from "../../src/cli/context.ts"
import { CliError } from "../../src/cli/errors.ts"
import { introspectPg } from "../../src/introspect/pg.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { defineTable } from "../../src/schema/table.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import { recordingIo } from "./cli-config.ts"
import type { AnySchema } from "./cli-config.ts"
import { migrationsHarness, posts, rejection } from "./migrations-harness.ts"

const h = migrationsHarness(vi)
let pg: PGlite
beforeEach(async () => {
  pg = await sharedPglite()
})

it("doctor on PostgreSQL gives the lock back and creates nothing", async () => {
  for (let i = 0; i < 2; i++) {
    const io = recordingIo()
    expect(await doctor(await openContext(live(posts()), io), {})).toBe(0)
    expect(io.err).toBe("")
    expect(io.out).toMatch(/^dialect: pg \(version 15, assumed\)\nserver: \d+\.\d+/)
    expect(io.out).toContain(
      `namespace: public\nmigration lock: free\nplan: 1 statement\nmigration files: none\n`,
    )
    expect(await tables()).toEqual([])
    const locks = await pg.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory'")
    expect(locks.rows).toEqual([])
  }
})

const [A, B, C] = ["20261218143000", "20261218143001", "20261218143002"]
const live = (schema: AnySchema, extra: CliEnvironment = {}) =>
  h.config("pg", schema, () => pgliteDriver(pg), extra)
const tables = async (): Promise<string[]> =>
  (
    await pg.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    )
  ).rows.map((r) => r.tablename)
const history = async () =>
  (await pg.query("SELECT id, name FROM sumak_migrations ORDER BY id")).rows

const mood = namedEnum("mood", ["ok", "sad"])
const make = (
  columns: Record<string, any> = {},
  indexes = [{ name: "ix_title", columns: ["title"] }],
) =>
  defineSchema({
    enums: [mood],
    views: {},
    tables: {
      users: { id: integer().primaryKey() },
      posts: defineTable(
        "posts",
        {
          id: integer().primaryKey(),
          user_id: integer().references("users", "id"),
          title: text().notNull().defaultTo("none"),
          mood: mood.column(),
          ...columns,
        },
        { indexes },
      ),
    },
  })
const lines = (): string[] => h.stdout.trimEnd().split("\n").sort()

describe("sumak migrate check --against live on PostgreSQL", () => {
  const against = () => h.run(live(make()), "check", { against: "live" })
  beforeEach(async () => {
    await h.generate(live(make()), "first")
    await h.run(live(make()), "up")
  })

  it("is 0 for a database nobody changed", async () => {
    expect(await against()).toBe(0)
    expect(h.stdout).toBe("1 checked\n")
  })

  it("lists what exists only in live", async () => {
    await pg.exec(`
      CREATE INDEX ix_x ON posts (mood);
      CREATE TABLE hand (id int);
      ALTER TABLE posts ADD COLUMN extra text;
      CREATE VIEW v_hand AS SELECT 1 AS one;
    `)
    expect(await against()).toBe(2)
    expect(lines()).toEqual([
      "column posts.extra exists only in live",
      "index ix_x exists only in live",
      "table hand exists only in live",
      "view v_hand exists only in live",
    ])
  })

  it("lists what is missing in live", async () => {
    await pg.exec("DROP INDEX ix_title; ALTER TABLE posts DROP COLUMN mood")
    expect(await against()).toBe(2)
    expect(lines()).toEqual([
      "column posts.mood is missing in live",
      "index ix_title is missing in live",
    ])
  })

  it("prints the SQL that restores what was changed", async () => {
    await pg.exec("ALTER TABLE posts ALTER COLUMN title SET DEFAULT 'other'")
    expect(await against()).toBe(2)
    expect(h.stdout).toBe(`ALTER TABLE "posts" ALTER COLUMN "title" SET DEFAULT 'none';\n`)
  })

  it("compares with the snapshot of the newest file, not with the schema of today", async () => {
    expect(await h.run(live(make({ body: text() })), "check", { against: "live" })).toBe(0)
    await h.generate(live(make({ body: text() })), "add_body")
    const error = await rejection(against())
    expect(error).toBeInstanceOf(CliError)
    expect(error.message).toContain(`  - pending ${B}_add_body.sql`)
  })
})

describe("sumak migrate verify on PostgreSQL", () => {
  const verify = () => h.run(live(make()), "verify")
  const files = async (...sql: string[]): Promise<void> => {
    for (const [i, text] of sql.entries()) h.write(`${[A, B, C][i]}_f.sql`, text)
    await h.run(live(make()), "hash")
  }

  it("rolls everything back and records nothing", async () => {
    await h.generate(live(make()), "first")
    await h.generate(live(make({ body: text() })), "add_body")
    expect(await verify()).toBe(0)
    expect(h.stdout).toBe("2 rehearsed\n")
    expect(await tables()).toEqual([])
    await h.run(live(make()), "up")
    expect(h.stdout).toBe("2 applied\n")
  })

  it("prints the file, the statement and the message of the server", async () => {
    await files(
      "CREATE TABLE a (id int);\n",
      "INSERT INTO a VALUES (1);\nALTER TABLE a ADD n int NOT NULL;\n",
    )
    expect(await verify()).toBe(1)
    expect(h.stderr).toContain(
      `error: step 2/2 of ${B}_f.sql failed: ALTER TABLE a ADD n int NOT NULL;`,
    )
    expect(h.stderr).toContain('column "n" of relation "a" contains null values')
    expect(await tables()).toEqual([])
  })

  it("stops at a file without a transaction", async () => {
    await files(
      "CREATE TABLE a (id int);\n",
      "-- sumak:transaction none\nCREATE INDEX CONCURRENTLY a_id ON a (id);\n",
      "CREATE TABLE c (id int);\n",
    )
    expect(await verify()).toBe(0)
    expect(h.stdout).toBe("1 rehearsed\n")
    expect(h.stderr).toContain(`not rehearsed: ${B}_f.sql, ${C}_f.sql\n`)
    expect(await tables()).toEqual([])
  })

  it("stops at a file that would commit the rehearsal", async () => {
    await files("CREATE TABLE a (id int);\n", "CREATE TABLE b (id int);\nCOMMIT;\n")
    expect(await verify()).toBe(0)
    expect(h.stdout).toBe("1 rehearsed\n")
    expect(h.stderr).toContain(`not rehearsed: ${B}_f.sql\n`)
    expect(await tables()).toEqual([])
  })

  it("rehearses beside a constraint of the same name that cannot be deferred", async () => {
    await files(
      "CREATE TABLE p (id int PRIMARY KEY);\nCREATE TABLE c (p int CONSTRAINT same REFERENCES p DEFERRABLE INITIALLY DEFERRED);\nCREATE TABLE d (p int CONSTRAINT same REFERENCES p);\n",
    )
    expect(await verify()).toBe(0)
    expect(h.stdout).toBe("1 rehearsed\n")
  })

  it("stops at a file that needs an enum value an earlier one commits", async () => {
    await pg.exec("CREATE TYPE mood AS ENUM ('ok'); CREATE TABLE a (m mood)")
    await files("ALTER TYPE mood ADD VALUE 'sad';\n", "INSERT INTO a VALUES ('sad');\n")
    expect(await verify()).toBe(0)
    expect(h.stdout).toBe("1 rehearsed\n")
    expect(h.stderr).toContain(`not rehearsed: ${B}_f.sql\n`)
    await h.run(live(make()), "up")
    expect(h.stdout).toBe("2 applied\n")
  })

  const deferred =
    "CREATE TABLE p (id int PRIMARY KEY);\nCREATE TABLE c (p int CONSTRAINT c_p REFERENCES p DEFERRABLE INITIALLY DEFERRED);\n"

  it("checks the deferred constraints after each file, as a commit does", async () => {
    await files(deferred, "INSERT INTO c VALUES (7);\n", "INSERT INTO p VALUES (7);\n")
    expect(await verify()).toBe(1)
    expect(h.stderr).toContain(`error: ${B}_f.sql: `)
    expect(h.stderr).toContain("c_p")
  })

  it("leaves them deferred inside the next file", async () => {
    await files(
      deferred,
      "INSERT INTO c VALUES (7);\nINSERT INTO p VALUES (7);\n",
      "ALTER TABLE c ADD n int;\nINSERT INTO c VALUES (8);\nINSERT INTO p VALUES (8);\n",
    )
    expect(await verify()).toBe(0)
    expect(h.stdout).toBe("3 rehearsed\n")
  })
})

describe("sumak migrate verify --shadow on PostgreSQL", () => {
  const shadow = (schema: AnySchema) =>
    h.run(
      h.config("pg", schema, undefined, { migrate: { shadow: () => pgliteDriver(pg) } }),
      "verify",
      { shadow: true },
    )

  it("applies every file, files without a transaction too, and finds no difference", async () => {
    await h.generate(live(make()), "first")
    h.write(`${B}_vacuum.sql`, "-- sumak:transaction none\nVACUUM;\n")
    await h.run(live(make()), "hash")
    expect(await shadow(make())).toBe(0)
    expect(h.stdout).toBe("2 rehearsed\n")
  })

  it("is 2 with the steps when the files do not make the schema", async () => {
    await h.generate(live(make()), "first")
    expect(await shadow(make({ body: text() }))).toBe(2)
    expect(h.stdout).toBe('-- alter_table\nALTER TABLE "posts" ADD COLUMN "body" text;\n\n')
  })

  it("refuses a table in any schema", async () => {
    await h.generate(live(make()), "first")
    await pg.exec("CREATE SCHEMA other; CREATE TABLE other.precious (id int)")
    expect((await rejection(shadow(make()))).message).toContain('has the table "precious"')
    expect((await pg.query("SELECT * FROM other.precious")).rows).toEqual([])
    expect(await tables()).toEqual([])
  })
})

describe("sumak migrate baseline and squash on PostgreSQL", () => {
  it("adopts a populated database, after which plan is empty", async () => {
    await h.run(live(make()), "push")
    await pg.exec("INSERT INTO posts (id, title) VALUES (1, 'a')")
    expect(await h.run(live(make()), "baseline")).toBe(0)
    expect(h.stdout).toBe("1 applied\n")
    expect(await history()).toEqual([{ id: A, name: `${A}_baseline.sql` }])
    await h.run(live(make()), "plan")
    expect(h.stdout).toBe("-- no changes\n")
    await h.run(live(make()), "baseline")
    expect(h.stdout).toBe("0 applied\n")
    expect(await h.run(live(make()), "check", { against: "live" })).toBe(0)
    expect((await pg.query("SELECT id, title FROM posts")).rows).toEqual([{ id: 1, title: "a" }])
  })

  it("does not count a view that recreateViews would rebuild as a difference", async () => {
    const schema = defineSchema({ tables: { t: { id: integer().primaryKey() } } }).views(
      ({ db, materialized }) => ({ ids: materialized(db.selectFrom("t").select("id")) }),
    )
    const config = live(schema, { migrate: { recreateViews: true } })
    await h.run(config, "push")
    expect(await h.run(config, "baseline")).toBe(0)
    expect(h.stdout).toBe("1 applied\n")
    expect(await h.run(config, "check", { against: "live" })).toBe(0)
    expect(h.stderr).toContain("ids")
    await h.run(config, "plan")
    expect(h.stdout).toContain("CREATE MATERIALIZED VIEW")
  })

  it("makes a fresh database that is the one the whole history made", async () => {
    const last = make({ body: text() }, [
      { name: "ix_title", columns: ["title"] },
      { name: "ix_body", columns: ["body"] },
    ])
    await h.generate(live(make()), "first")
    await h.generate(live(last), "add_body")
    await h.run(live(last), "up")
    const whole = await introspectPg(pgliteDriver(pg))

    await h.run(h.config("pg", last), "squash", { through: B })
    await h.run(live(last), "up")
    expect(h.stdout).toBe("0 applied\n")
    expect(await history()).toEqual([{ id: B, name: `${B}_baseline.sql` }])
    expect(await introspectPg(pgliteDriver(pg))).toEqual(whole)

    pg = await sharedPglite()
    await h.run(live(last), "up")
    expect(h.stdout).toBe("1 applied\n")
    expect(await introspectPg(pgliteDriver(pg))).toEqual(whole)
  })
})
