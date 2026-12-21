import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver } from "../../src/driver/types.ts"
import {
  applyMigration,
  MigrationStepError,
  planMigration,
  stepGroups,
} from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { IndexDef, TableConstraints } from "../../src/schema/table.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

type Dialect = Parameters<typeof sumak>[0]["dialect"]
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tables = Record<string, any>

const plan = (before: Tables, after: Tables, opts: MigrationOptions = {}, dialect?: Dialect) =>
  planMigration(
    sumak({ dialect: dialect ?? pgDialect(), schema: defineSchema({ tables: {} }) }),
    before,
    after,
    opts,
  )
const steps = (before: Tables, after: Tables, opts?: MigrationOptions, dialect?: Dialect) => {
  const p = plan(before, after, opts, dialect)
  return p.steps.map((s, i) => [p.modes[i], s.sql])
}

const columns = { id: integer().primaryKey(), email: varchar(255) }
const table = (indexes: IndexDef[] = [], constraints: TableConstraints = {}): Tables => ({
  users: defineTable("users", columns, { indexes, constraints } as never),
})
const index: IndexDef = { name: "users_email_idx", columns: ["email"] }
const online: IndexDef = { ...index, concurrently: true }

describe("concurrent indexes", () => {
  it("builds an index that asks for it outside a transaction", () => {
    expect(steps(table(), table([online]))).toEqual([
      ["none", 'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email")'],
    ])
    expect(steps(table(), table([index]))).toEqual([
      ["shared", 'CREATE INDEX "users_email_idx" ON "users" ("email")'],
    ])
  })

  it("drops an index that asked for it the same way", () => {
    expect(steps(table([online]), table(), { allowDestructive: true })).toEqual([
      ["none", 'DROP INDEX CONCURRENTLY IF EXISTS "users_email_idx"'],
    ])
  })

  it("concurrentIndexes: true does it for every index", () => {
    const opts = { concurrentIndexes: true, allowDestructive: true }
    expect(
      steps(table([index]), table([{ ...index, columns: ["id", "email"], unique: true }]), opts),
    ).toEqual([
      ["none", 'DROP INDEX CONCURRENTLY IF EXISTS "users_email_idx"'],
      ["none", 'CREATE UNIQUE INDEX CONCURRENTLY "users_email_idx" ON "users" ("id", "email")'],
    ])
  })

  it("setting it on an index that exists changes nothing", () => {
    expect(steps(table([index]), table([online]))).toEqual([])
    expect(steps(table([online]), table([index]))).toEqual([])
  })

  it("stays plain for a table the plan creates", () => {
    const created = steps({}, table([online]), { concurrentIndexes: true })
    expect(created[1]).toEqual(["shared", 'CREATE INDEX "users_email_idx" ON "users" ("email")'])
  })

  it.each<[string, Dialect, string, string]>([
    ["mysql", mysqlDialect(), "none", "CREATE INDEX `users_email_idx` ON `users` (`email`)"],
    ["sqlite", sqliteDialect(), "shared", 'CREATE INDEX "users_email_idx" ON "users" ("email")'],
    ["mssql", mssqlDialect(), "shared", "CREATE INDEX [users_email_idx] ON [users] ([email])"],
  ])("is ignored on %s", (_, dialect, mode, expected) => {
    expect(steps(table(), table([online]), { concurrentIndexes: true }, dialect)).toEqual([
      [mode, expected],
    ])
  })
})

const users = (email: any) => ({ id: integer().primaryKey(), email })
const nullable = { users: users(varchar(255)) }
const required = { users: users(varchar(255).notNull()) }
const posts = (constrained: boolean) => ({
  ...nullable,
  posts: {
    id: integer().primaryKey(),
    user_id: constrained ? integer().references("users", "id") : integer(),
  },
})
const minimum = { checks: [{ name: "users_id_min", expression: "id > 0" }] }

describe("safe: true on PostgreSQL", () => {
  const safe = { safe: true }

  it("proves NOT NULL with a check that is validated in a step of its own", () => {
    expect(steps(nullable, required, safe)).toEqual([
      [
        "shared",
        'ALTER TABLE "users" ADD CONSTRAINT "users_email_not_null" CHECK (("email" IS NOT NULL)) NOT VALID',
      ],
      ["own", 'ALTER TABLE "users" VALIDATE CONSTRAINT "users_email_not_null"'],
      ["shared", 'ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL'],
      ["shared", 'ALTER TABLE "users" DROP CONSTRAINT "users_email_not_null"'],
    ])
  })

  it("is not destructive, although it drops the helper check", () => {
    expect(plan(nullable, required, safe).hasDestructiveSteps).toBe(false)
  })

  it("adds a foreign key NOT VALID and validates it", () => {
    expect(steps(posts(false), posts(true), safe)).toEqual([
      [
        "shared",
        'ALTER TABLE "posts" ADD CONSTRAINT "posts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") NOT VALID',
      ],
      ["own", 'ALTER TABLE "posts" VALIDATE CONSTRAINT "posts_user_id_fkey"'],
    ])
  })

  it("adds a check NOT VALID and validates it, and names one without a name", () => {
    expect(steps(table(), table([], minimum), safe)).toEqual([
      ["shared", 'ALTER TABLE "users" ADD CONSTRAINT "users_id_min" CHECK (id > 0) NOT VALID'],
      ["own", 'ALTER TABLE "users" VALIDATE CONSTRAINT "users_id_min"'],
    ])
    expect(steps(table(), table([], { checks: [{ expression: "id > 0" }] }), safe)).toEqual([
      ["shared", 'ALTER TABLE "users" ADD CONSTRAINT "users_check" CHECK (id > 0) NOT VALID'],
      ["own", 'ALTER TABLE "users" VALIDATE CONSTRAINT "users_check"'],
    ])
  })

  it("does not reuse the name PostgreSQL gave an earlier check without one", () => {
    const first = { expression: "id > 0" }
    const after = table([], { checks: [first, { expression: "id < 9" }] })
    expect(steps(table([], { checks: [first] }), after, safe).map(([, text]) => text)).toEqual([
      'ALTER TABLE "users" ADD CONSTRAINT "users_check1" CHECK (id < 9) NOT VALID',
      'ALTER TABLE "users" VALIDATE CONSTRAINT "users_check1"',
    ])
  })

  it("takes the check of a new column out of ADD COLUMN", () => {
    const after = { users: { ...columns, nick: text().check("nick <> ''") } }
    expect(steps({ users: columns }, after, safe)).toEqual([
      [
        "shared",
        'ALTER TABLE "users" ADD COLUMN "nick" text, ADD CONSTRAINT "users_nick_check" CHECK (nick <> \'\') NOT VALID',
      ],
      ["own", 'ALTER TABLE "users" VALIDATE CONSTRAINT "users_nick_check"'],
    ])
  })

  it("validates the check of a new column by the name the column gives it", () => {
    const after = { users: { ...columns, nick: text().check("nick <> ''", { name: "ck_nick" }) } }
    expect(steps({ users: columns }, after, safe).map(([, sql]) => sql)).toEqual([
      'ALTER TABLE "users" ADD COLUMN "nick" text, ADD CONSTRAINT "ck_nick" CHECK (nick <> \'\') NOT VALID',
      'ALTER TABLE "users" VALIDATE CONSTRAINT "ck_nick"',
    ])
  })

  it("fills a new NOT NULL column before it proves it", () => {
    const after = { users: { ...columns, nick: text().notNull() } }
    const got = steps({ users: columns }, after, {
      ...safe,
      backfill: { "users.nick": sql`'x'` },
    })
    expect(got.map(([mode]) => mode)).toEqual([
      "shared",
      "shared",
      "shared",
      "own",
      "shared",
      "shared",
    ])
    expect(got[0]![1]).toBe('ALTER TABLE "users" ADD COLUMN "nick" text')
    expect(got[1]![1]).toMatch(/^UPDATE "users"/)
    expect(got[2]![1]).toContain('"users_nick_not_null" CHECK (("nick" IS NOT NULL)) NOT VALID')
    expect(got[3]![1]).toBe('ALTER TABLE "users" VALIDATE CONSTRAINT "users_nick_not_null"')
  })

  it("leaves the table of a CREATE TABLE and a unique constraint as they are", () => {
    expect(steps({}, required, safe)).toEqual(steps({}, required))
    const unique = { users: users(varchar(255).unique()) }
    expect(steps(nullable, unique, safe)).toEqual([
      ["shared", 'ALTER TABLE "users" ADD CONSTRAINT "users_email_key" UNIQUE ("email")'],
    ])
  })

  it("prints the plain form without it", () => {
    expect(steps(nullable, required)).toEqual([
      ["shared", 'ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL'],
    ])
    expect(steps(posts(false), posts(true))).toEqual([
      [
        "shared",
        'ALTER TABLE "posts" ADD CONSTRAINT "posts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id")',
      ],
    ])
  })
})

describe("safe: true on the other dialects", () => {
  const changes: [Tables, Tables][] = [
    [nullable, required],
    [posts(false), posts(true)],
    [table(), table([], minimum)],
  ]
  const others: [string, Dialect][] = [
    ["mysql", mysqlDialect()],
    ["mariadb", mysqlDialect({ flavor: "mariadb" })],
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ]
  it.each(others)("prints the plain form on %s", (_, dialect) => {
    for (const [before, after] of changes) {
      const got = steps(before, after, { safe: true }, dialect)
      expect(got).toEqual(steps(before, after, {}, dialect))
      expect(got.length).toBeGreaterThan(0)
      expect(JSON.stringify(got)).not.toMatch(/NOT VALID|VALIDATE/)
    }
  })

  it("makes a column NOT NULL in one statement on MySQL and SQL Server", () => {
    expect(steps(nullable, required, { safe: true }, mysqlDialect())).toEqual([
      ["none", "ALTER TABLE `users` MODIFY COLUMN `email` varchar(255) NOT NULL"],
    ])
    expect(steps(nullable, required, { safe: true }, mssqlDialect())).toEqual([
      ["shared", "ALTER TABLE [users] ALTER COLUMN [email] nvarchar(255) NOT NULL"],
    ])
  })
})

describe("running a plan with every step mode", () => {
  const before = posts(false)
  const after = {
    users: defineTable("users", { ...columns, nick: text() }, { indexes: [online] }),
    posts: posts(true).posts,
  }

  const recording = (fail?: RegExp): { driver: Driver; ran: string[] } => {
    const ran: string[] = []
    return {
      ran,
      driver: mockDriver("pg", {
        connection: "single",
        async query(text) {
          ran.push(text)
          return text.includes("pg_try_advisory") ? [{ locked: true }] : []
        },
        async execute(text) {
          ran.push(text)
          if (fail?.test(text)) throw new Error("refused")
          return { affected: 0 }
        },
      }),
    }
  }

  it("groups the steps by mode", () => {
    expect(
      stepGroups(plan(before, after, { safe: true })).map((g) => [g.mode, g.steps.length]),
    ).toEqual([
      ["shared", 1],
      ["none", 1],
      ["shared", 1],
      ["own", 1],
    ])
  })

  it("commits before a concurrent build and holds one session lock over all of it", async () => {
    const { driver, ran } = recording()
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    const { applied } = await applyMigration(db, before, after, { safe: true })
    expect(applied).toBe(4)
    expect(ran[0]).toContain("pg_try_advisory_lock(")
    expect(ran.at(-1)).toContain("pg_advisory_unlock(")
    expect(ran.slice(1, -1)).toEqual([
      "BEGIN",
      'ALTER TABLE "users" ADD COLUMN "nick" text',
      "COMMIT",
      'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email")',
      "BEGIN",
      'ALTER TABLE "posts" ADD CONSTRAINT "posts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") NOT VALID',
      "COMMIT",
      "BEGIN",
      'ALTER TABLE "posts" VALIDATE CONSTRAINT "posts_user_id_fkey"',
      "COMMIT",
    ])
  })

  it("names what stays applied when a later group fails", async () => {
    const { driver } = recording(/CONCURRENTLY/)
    const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: {} }) })
    const error = await applyMigration(db, before, after, { safe: true }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationStepError)
    expect((error as MigrationStepError).index).toBe(1)
    expect((error as MigrationStepError).applied).toEqual([
      'ALTER TABLE "users" ADD COLUMN "nick" text',
    ])
  })
})
