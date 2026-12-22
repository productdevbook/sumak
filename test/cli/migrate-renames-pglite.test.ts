import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import type { AnySchema } from "./cli-config.ts"
import { migrationsHarness, rejection } from "./migrations-harness.ts"

const h = migrationsHarness(vi)
let pg: PGlite
beforeEach(async () => {
  pg = await sharedPglite()
})

const live = (schema: AnySchema) => h.config("pg", schema, () => pgliteDriver(pg))

/** Everything that can name a column: keys of both kinds, an index, a view and a policy. */
const make = (users: string, name: string): AnySchema =>
  defineSchema({
    tables: {
      [users]: defineTable(
        users,
        {
          id: integer().primaryKey(),
          [name]: text().notNull().unique(),
          kind: text().notNull().oneOf(["a", "b"]),
        },
        {
          constraints: {
            uniques: [[name, "kind"]],
            checks: [{ name: "short", expression: `length(${name}) < 9` }],
          },
          indexes: [{ name: "ix_name", columns: [name] }],
        } as never,
      ),
      posts: {
        id: integer().primaryKey(),
        author: text().references(users as never, name as never),
      },
    } as never,
  })

const statements = (): string[] => h.stdout.match(/^[A-Z].*;$/gm) ?? []
const columns = async (table: string): Promise<string[]> =>
  (
    await pg.query<{ name: string }>(
      "SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position",
      [table],
    )
  ).rows.map((r) => r.name)

describe("renames on PostgreSQL", () => {
  beforeEach(async () => {
    await h.run(live(make("users", "fullname")), "push")
    await pg.exec("INSERT INTO users VALUES (1, 'Ada', 'a'); INSERT INTO posts VALUES (1, 'Ada')")
  })

  it("stops on a likely one, and reading leaves the table as it was", async () => {
    const error = await rejection(h.run(live(make("users", "name")), "plan"))
    expect(error.message).toContain("possible rename users.fullname -> users.name; pass --rename")
    await h.run(live(make("users", "name")), "plan", { rename: ["users.fullname=name"] })
    expect(await columns("users")).toEqual(["id", "fullname", "kind"])
  })

  it("plans the rename of a column alone, with every key that names it", async () => {
    const next = live(make("users", "name"))
    const flags = { rename: ["users.fullname=name"] }
    await h.run(next, "plan", flags)
    expect(statements()).toEqual(['ALTER TABLE "users" RENAME COLUMN "fullname" TO "name";'])
    expect(h.stderr).toBe("1 statement: 1 alter_table\n")

    expect(await h.run(next, "push", flags)).toBe(0)
    expect((await pg.query("SELECT name FROM users")).rows).toEqual([{ name: "Ada" }])
    await h.run(next, "plan")
    expect(h.stdout).toBe("-- no changes\n")
    await expect(pg.exec("INSERT INTO posts VALUES (2, 'Eve')")).rejects.toThrow(/foreign key/)
  })

  it("plans the rename of a table and its column", async () => {
    const next = live(make("people", "name"))
    const flags = { "rename-table": ["users=people"], rename: ["people.fullname=name"] }
    await h.run(next, "plan", flags)
    expect(statements()).toEqual([
      'ALTER TABLE "users" RENAME TO "people";',
      'ALTER TABLE "people" RENAME COLUMN "fullname" TO "name";',
    ])
    expect(await h.run(next, "push", flags)).toBe(0)
    await h.run(next, "plan")
    expect(h.stdout).toBe("-- no changes\n")
  })

  it("asks once, and pushes the rename", async () => {
    const next = live(make("users", "name"))
    expect(await h.run(next, "push", {}, { isTTY: true, answers: ["y"] })).toBe(0)
    expect(h.questions).toEqual(["Is users.fullname now users.name? [y/N] "])
    expect(await columns("users")).toEqual(["id", "name", "kind"])
  })

  it("generate writes only the rename, and up applies it", async () => {
    pg = await sharedPglite()
    await h.generate(live(make("users", "fullname")), "first")
    await h.run(live(make("users", "fullname")), "up")
    const next = live(make("users", "name"))
    const renaming = { rename: ["users.fullname=name"], "allow-destructive": true }
    await h.generate(next, "second", renaming)
    expect(h.read(h.files()[1]!)).toContain('RENAME COLUMN "fullname" TO "name"')
    expect(h.read(h.files()[1]!)).not.toContain("DROP INDEX")
    expect(await h.run(next, "up", { yes: true })).toBe(0)
    expect(await columns("users")).toEqual(["id", "name", "kind"])
  })

  it("readLiveSchema() keeps the names of the database, and lists no removal", async () => {
    const db = sumak({
      dialect: pgDialect(),
      driver: pgliteDriver(pg),
      schema: make("people", "name"),
    })
    const { before, removals } = await readLiveSchema(db, make("people", "name"), {
      renames: { tables: { users: "people" }, columns: { "people.fullname": "name" } },
    })
    expect(removals).toEqual([])
    const { tables } = before as unknown as {
      tables: Record<string, { columns: object; indexes: unknown[] }>
    }
    expect(Object.keys(tables).sort()).toEqual(["posts", "users"])
    expect(Object.keys(tables.users!.columns)).toContain("fullname")
    expect(tables.users!.indexes).toEqual([{ name: "ix_name", columns: ["fullname"] }])
  })
})

interface Lock {
  readonly relname: string
  readonly mode: string
}

/** Collects what is locked on the tables of the user after each statement of a command. */
function watched(locks: Lock[]): PGlite {
  return new Proxy(pg, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop !== "query") return typeof value === "function" ? value.bind(target) : value
      return async (...args: Parameters<PGlite["query"]>) => {
        const result = await target.query(...args)
        const held = await target.query<Lock>(
          `SELECT c.relname, l.mode FROM pg_locks l
             JOIN pg_class c ON c.oid = l.relation
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND l.mode <> 'AccessShareLock'`,
        )
        locks.push(...held.rows)
        return result
      }
    },
  })
}

/** Every object whose stored text names the column of the table. */
const everything = (users: string, name: string): AnySchema => {
  const { tables } = make(users, name)
  return defineSchema({ tables } as never)
    .views((({ db }: any) => ({
      named: db
        .selectFrom(users)
        .where((s: any) => s[users][name].isNull({ negate: true }))
        .select("id"),
    })) as never)
    .rls({ [users]: "enable" } as never)
    .policies((({ createPolicy }: any) => [
      createPolicy("own")
        .on(users)
        .using(sql.unsafe(`${name} = current_user`))
        .withCheck(sql.unsafe(`length(${name}) > 1`))
        .build(),
    ]) as never) as unknown as AnySchema
}

describe("reading for a rename", () => {
  const flags = { "rename-table": ["users=people"], rename: ["people.fullname=name"] }
  const renames = [
    'ALTER TABLE "users" RENAME TO "people";',
    'ALTER TABLE "people" RENAME COLUMN "fullname" TO "name";',
  ]
  beforeEach(async () => {
    await h.run(live(everything("users", "fullname")), "push")
  })

  it("compares a view, a policy, a check and the keys under the new names", async () => {
    const next = live(everything("people", "name"))
    await h.run(next, "plan", flags)
    expect(statements()).toEqual(renames)
    expect(await h.run(next, "push", flags)).toBe(0)
    await h.run(next, "plan")
    expect(h.stdout).toBe("-- no changes\n")
  })

  it("locks no table of the user, and changes none", async () => {
    const locks: Lock[] = []
    const watching = h.config("pg", everything("people", "name"), () =>
      pgliteDriver(watched(locks)),
    )
    await h.run(watching, "plan", flags)
    expect(statements()).toEqual(renames)
    expect(locks).toEqual([])
    expect(await columns("users")).toEqual(["id", "fullname", "kind"])
    expect(await columns("people")).toEqual([])
  })

  it("compares a definition that changed with the rename as different", async () => {
    await pg.exec(
      "ALTER TABLE users DROP CONSTRAINT short; ALTER TABLE users ADD CONSTRAINT short CHECK (length(fullname) < 5)",
    )
    await h.run(live(everything("people", "name")), "plan", flags)
    expect(statements()).toEqual(expect.arrayContaining(renames))
    expect(h.stdout).toContain('DROP CONSTRAINT "short"')
    expect(h.stdout).toMatch(/ADD CONSTRAINT "short" CHECK \(.*< 9/)
  })

  it("lets a view take the name its table had", async () => {
    const compat = (make("people", "name") as any).views(({ db }: any) => ({
      users: db.selectFrom("people").select("id"),
    }))
    await pg.exec(
      "DROP VIEW named; DROP POLICY own ON users; ALTER TABLE users DISABLE ROW LEVEL SECURITY",
    )
    const next = live(compat)
    await h.run(next, "plan", flags)
    expect(statements().slice(0, 2)).toEqual(renames)
    expect(statements()).toHaveLength(3)
    expect(statements()[2]).toMatch(/^CREATE .*VIEW "users"/)
    expect(await h.run(next, "push", flags)).toBe(0)
    await h.run(next, "plan")
    expect(h.stdout).toBe("-- no changes\n")
  })
})
