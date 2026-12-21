import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import type { Mysql2Pool } from "../../src/drivers/mysql2.ts"
import { count } from "../../src/mysql.ts"
import { caslAuthz, multiTenant } from "../../src/plugin/factories.ts"
import { and } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { boolean, integer, jsonb, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveMysqlDialect } from "../helpers/live-server.ts"

/**
 * Opt-in MySQL roundtrip suite. Mirrors a subset of the PGlite test
 * but speaks MySQL syntax. Wakes up only when `MYSQL_URL` points at a
 * reachable server, e.g.:
 *
 *   MYSQL_URL='mysql://root:pass@127.0.0.1:3306/sumak_test' bunx vitest run test/integration/mysql.test.ts
 *
 * The user must have created the database and granted DROP / CREATE
 * privileges on it. No MySQL-equivalent of PGlite exists, so we lean
 * on the live server — the test file is gated to keep CI happy.
 *
 * `mysql2` is not in the project's devDependencies on purpose; it's
 * dynamically imported so a teammate without it installed sees the
 * gated tests skip cleanly, not crash on import.
 */

const MYSQL_URL = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  ?.env?.MYSQL_URL
const enabled = !!MYSQL_URL

const db = sumak({
  dialect: liveMysqlDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        email: text().notNull(),
        age: integer(),
        active: boolean().defaultTo(true),
        meta: jsonb(),
      },
      posts: {
        id: serial().primaryKey(),
        title: text().notNull(),
        body: text(),
        userId: integer().notNull(),
      },
    },
  }),
})

let pool: Mysql2Pool

beforeAll(async () => {
  if (!enabled) return
  // Dynamic import so `mysql2` only resolves when the suite is
  // actually running. The package is intentionally not in
  // devDependencies — the runtime import string is built at call
  // time to keep the type checker from trying to resolve the
  // module statically.
  const moduleName = "mysql2/promise"
  const mysql = (await import(moduleName)) as {
    createPool: (url: string) => Mysql2Pool
  }
  pool = mysql.createPool(MYSQL_URL!)

  // Re-create schema each run. MySQL doesn't have transactional DDL,
  // so we can't wrap this in a transaction — just drop + create.
  const conn = await pool.getConnection()
  try {
    await conn.query("DROP TABLE IF EXISTS posts")
    await conn.query("DROP TABLE IF EXISTS users")
    await conn.query(`
      CREATE TABLE users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        age INT,
        active BOOLEAN DEFAULT true,
        meta JSON
      )
    `)
    await conn.query(`
      CREATE TABLE posts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT,
        userId INT,
        FOREIGN KEY (userId) REFERENCES users(id)
      )
    `)
    await conn.query(`
      INSERT INTO users (name, email, age, active, meta) VALUES
        ('Alice', 'alice@example.com', 30, true, '{"role": "admin"}'),
        ('Bob', 'bob@example.com', 25, true, '{"role": "user"}'),
        ('Charlie', 'charlie@example.com', 35, false, NULL)
    `)
    await conn.query(`
      INSERT INTO posts (title, body, userId) VALUES
        ('Hello World', 'First post', 1),
        ('Second Post', 'Another one', 1),
        ('Bob Post', 'From Bob', 2)
    `)
  } finally {
    conn.release()
  }
})

afterAll(async () => {
  if (!enabled) return
  await (pool as unknown as { end?: () => Promise<void> }).end?.()
})

async function run(query: {
  sql: string
  params: readonly unknown[]
}): Promise<{ rows: Record<string, unknown>[] }> {
  const [rows] = await pool.query(query.sql, [...query.params])
  if (Array.isArray(rows)) return { rows: rows as Record<string, unknown>[] }
  return { rows: [] }
}

describe.skipIf(!enabled)("MySQL integration — SELECT", () => {
  it("SELECT all rows", async () => {
    const q = db.selectFrom("users").toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(3)
  })

  it("WHERE eq", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(1)
    expect(r.rows[0].name).toBe("Alice")
  })

  it("WHERE gt + AND", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => and(users.age.gt(20), users.active.eq(true)))
      .toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(2)
  })

  it("WHERE IN", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.id.in([1, 3]))
      .toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(2)
  })

  it("WHERE LIKE", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.name.like("%ob%"))
      .toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(1)
    expect(r.rows[0].name).toBe("Bob")
  })

  it("WHERE IS NULL", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.meta.isNull())
      .toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(1)
    expect(r.rows[0].name).toBe("Charlie")
  })

  it("ORDER BY + LIMIT", async () => {
    const q = db.selectFrom("users").orderBy("age", "DESC").limit(2).toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(2)
    expect(r.rows[0].name).toBe("Charlie")
  })

  it("COUNT(*) aggregate", async () => {
    const q = db.selectFrom("users").select({ total: count() }).toSQL()
    const r = await run(q)
    // MySQL returns COUNT as a numeric/bigint depending on driver
    // settings — coerce before asserting.
    expect(Number(r.rows[0].total)).toBe(3)
  })

  it("INNER JOIN", async () => {
    const q = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
      .select("name", "title")
      .toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(3)
  })
})

describe.skipIf(!enabled)("MySQL integration — mutations", () => {
  it("INSERT", async () => {
    const q = db
      .insertInto("users")
      .values({ name: "Dave", email: "dave@example.com", age: 40, active: true, meta: null })
      .toSQL()
    await run(q)
    const check = await run(
      db
        .selectFrom("users")
        .where(({ users }) => users.name.eq("Dave"))
        .toSQL(),
    )
    expect(check.rows.length).toBe(1)
    expect(Number(check.rows[0].age)).toBe(40)
  })

  it("UPDATE with WHERE", async () => {
    const q = db
      .update("users")
      .set({ age: 41 })
      .where(({ users }) => users.name.eq("Dave"))
      .toSQL()
    await run(q)
    const check = await run(
      db
        .selectFrom("users")
        .where(({ users }) => users.name.eq("Dave"))
        .toSQL(),
    )
    expect(Number(check.rows[0].age)).toBe(41)
  })

  it("DELETE with WHERE", async () => {
    const q = db
      .deleteFrom("users")
      .where(({ users }) => users.name.eq("Dave"))
      .toSQL()
    await run(q)
    const check = await run(
      db
        .selectFrom("users")
        .where(({ users }) => users.name.eq("Dave"))
        .toSQL(),
    )
    expect(check.rows.length).toBe(0)
  })

  it("INSERT respects the WHERE-guard's predicate type", async () => {
    // Regression for the silent `.where()` bug (PR #95). MySQL must
    // see the WHERE clause carry through with bound parameters —
    // otherwise a row-scoped DELETE would wipe the whole table.
    const q = db
      .deleteFrom("posts")
      .where(({ posts }) => posts.id.eq(999))
      .toSQL()
    expect(q.params.length).toBeGreaterThan(0)
    expect(q.sql.toUpperCase()).toContain("WHERE")
  })
})

describe.skipIf(!enabled)("MySQL integration — boolean literals", () => {
  it("active = TRUE matches rows correctly", async () => {
    // MySQL doesn't have a real BOOLEAN — it's TINYINT(1). The dialect
    // printer is responsible for emitting the value side as `1`/`0`
    // so the comparison succeeds. This pins that behavior.
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.active.eq(true))
      .toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(2)
    expect(r.rows.every((row) => Number(row.active) === 1)).toBe(true)
  })

  it("filter with a boolean literal", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.active.eq(sql.lit(false)))
      .toSQL()
    const r = await run(q)
    expect(r.rows.length).toBe(1)
    expect(r.rows[0].name).toBe("Charlie")
  })
})

describe.skipIf(!enabled)("MySQL integration — row-scoped upserts", () => {
  const tables = {
    members: {
      id: integer().primaryKey(),
      name: text().notNull(),
      tenant_id: integer().notNull().defaultTo(0),
      note: text(),
    },
  }
  const tenant = sumak({
    dialect: liveMysqlDialect(),
    schema: defineSchema({ tables }),
    plugins: [multiTenant({ tables: ["members"], tenantId: () => 7 })],
  })
  const rules = new AbilityBuilder(createMongoAbility)
  for (const action of ["read", "update"]) rules.can(action, "Member", { tenant_id: 7 })
  const authz = sumak({
    dialect: liveMysqlDialect(),
    schema: defineSchema({ tables }),
    plugins: [caslAuthz({ ability: rules.build(), subjects: { members: "Member" } })],
  })

  beforeEach(async () => {
    await pool.query("DROP TABLE IF EXISTS members")
    await pool.query(
      "CREATE TABLE members (id INT PRIMARY KEY, name TEXT NOT NULL, tenant_id INT NOT NULL, note TEXT)",
    )
    await pool.query("INSERT INTO members VALUES (1, 'theirs', 3, 'keep'), (2, 'ours', 7, 'keep')")
  })

  const members = async () =>
    (await run({ sql: "SELECT id, name, tenant_id, note FROM members ORDER BY id", params: [] }))
      .rows

  it("a conflicting row of another tenant keeps its tenant and its values", async () => {
    for (const id of [1, 2]) {
      await run(
        tenant
          .insertInto("members")
          .values({ id, name: "new" })
          .onConflict(["id"])
          .doUpdate({ name: "hijack", note: "hijack" })
          .toSQL(),
      )
    }
    expect(await members()).toEqual([
      { id: 1, name: "theirs", tenant_id: 3, note: "keep" },
      { id: 2, name: "hijack", tenant_id: 7, note: "hijack" },
    ])
  })

  it("a conflicting row the ability may not update keeps its values", async () => {
    for (const id of [1, 2]) {
      await run(
        authz
          .insertInto("members")
          .values({ id, name: "new", tenant_id: 7 })
          .onConflict(["id"])
          .doUpdate({ name: "hijack", note: "hijack" })
          .toSQL(),
      )
    }
    expect(await members()).toEqual([
      { id: 1, name: "theirs", tenant_id: 3, note: "keep" },
      { id: 2, name: "hijack", tenant_id: 7, note: "hijack" },
    ])
  })
})
