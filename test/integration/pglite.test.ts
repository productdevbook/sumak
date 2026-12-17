import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { case_, count } from "../../src/pg.ts"
import { and, exists, not, or } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { boolean, integer, jsonb, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { sharedPglite } from "./shared-pglite.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        email: text().notNull(),
        age: integer(),
        active: boolean().defaultTo(true),
        meta: jsonb(),
        createdAt: timestamp().defaultTo("now()"),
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

let pg: PGlite

beforeAll(async () => {
  pg = await sharedPglite()

  await pg.exec(`
    CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      age INTEGER,
      active BOOLEAN DEFAULT true,
      meta JSONB,
      "createdAt" TIMESTAMP DEFAULT now()
    );

    CREATE TABLE posts (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT,
      "userId" INTEGER REFERENCES users(id)
    );

    INSERT INTO users (name, email, age, active, meta) VALUES
      ('Alice', 'alice@example.com', 30, true, '{"role": "admin"}'),
      ('Bob', 'bob@example.com', 25, true, '{"role": "user"}'),
      ('Charlie', 'charlie@example.com', 35, false, null);

    INSERT INTO posts (title, body, "userId") VALUES
      ('Hello World', 'First post', 1),
      ('Second Post', 'Another one', 1),
      ('Bob Post', 'From Bob', 2);
  `)
})

afterAll(async () => {
  await pg.close()
})

async function run(query: { sql: string; params: readonly unknown[] }) {
  return pg.query<Record<string, any>>(query.sql, query.params as any[])
}

describe("PGlite Integration — SELECT", () => {
  it("SELECT all users", async () => {
    const q = db.selectFrom("users").toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(3)
  })

  it("SELECT specific columns", async () => {
    const q = db.selectFrom("users").select("id", "name").toSQL()
    const result = await run(q)
    expect(result.rows[0]).toHaveProperty("id")
    expect(result.rows[0]).toHaveProperty("name")
    expect(result.rows[0]).not.toHaveProperty("email")
  })

  it("WHERE eq", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(1)
    expect(result.rows[0].name).toBe("Alice")
  })

  it("WHERE gt", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.age.gt(28))
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(2)
  })

  it("WHERE LIKE", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.name.like("%ob%"))
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(1)
    expect(result.rows[0].name).toBe("Bob")
  })

  it("WHERE IN", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.id.in([1, 3]))
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(2)
  })

  it("WHERE IS NULL", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.meta.isNull())
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(1)
    expect(result.rows[0].name).toBe("Charlie")
  })

  it("WHERE BETWEEN", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.age.between(25, 30))
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(2)
  })

  it("WHERE AND", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => and(users.active.eq(true), users.age.gt(28)))
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(1)
    expect(result.rows[0].name).toBe("Alice")
  })

  it("WHERE OR", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => or(users.name.eq("Alice"), users.name.eq("Bob")))
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(2)
  })

  it("WHERE NOT", async () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => not(users.active.eq(true)))
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(1)
    expect(result.rows[0].name).toBe("Charlie")
  })

  it("ORDER BY + LIMIT + OFFSET", async () => {
    const q = db.selectFrom("users").orderBy("name").limit(2).offset(1).toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(2)
    expect(result.rows[0].name).toBe("Bob")
  })

  it("DISTINCT", async () => {
    const q = db.selectFrom("users").select("active").distinct().toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(2)
  })

  it("GROUP BY + COUNT", async () => {
    const q = db
      .selectFrom("users")
      .select("active")
      .select({ cnt: count() })
      .groupBy("active")
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(2)
  })
})

describe("PGlite Integration — JOIN", () => {
  it("INNER JOIN", async () => {
    const q = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
      .select("name", "title")
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(3)
  })

  it("LEFT JOIN", async () => {
    const q = db
      .selectFrom("users")
      .leftJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
      .select("name", "title")
      .toSQL()
    const result = await run(q)
    // Charlie has no posts → null title
    expect(result.rows.length).toBe(4)
  })
})

describe("PGlite Integration — INSERT", () => {
  it("INSERT + RETURNING", async () => {
    const q = db
      .insertInto("users")
      .values({ name: "Diana", email: "diana@example.com" })
      .returningAll()
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(1)
    expect(result.rows[0].name).toBe("Diana")
    expect(result.rows[0].id).toBeDefined()
  })

  it("INSERT + ON CONFLICT DO NOTHING", async () => {
    // Need a unique constraint for this — use a raw query for setup
    await pg.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email)")
    const q = db
      .insertInto("users")
      .values({ name: "Alice", email: "alice@example.com" })
      .onConflict(["email"])
      .doNothing()
      .toSQL()
    // Should not throw
    const result = await run(q)
    expect(result.rows.length).toBe(0)
  })

  it("INSERT OVERRIDING SYSTEM VALUE — inserts user-supplied value into GENERATED ALWAYS column", async () => {
    // Create a fresh table with an identity column declared
    // GENERATED ALWAYS — PG normally rejects user-provided values for
    // such columns. With OVERRIDING SYSTEM VALUE the INSERT is allowed
    // to bypass that protection. We use raw SQL for setup because the
    // schema layer does not yet expose `GENERATED ALWAYS AS IDENTITY`.
    await pg.exec(`
      CREATE TABLE orders_gen_always (
        id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        customer_id INTEGER NOT NULL
      )
    `)

    // Sanity check: without OVERRIDING this would fail.
    const ordersDb = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          orders_gen_always: {
            id: integer().primaryKey(),
            customer_id: integer().notNull(),
          },
        },
      }),
    })

    const insertWithOverride = ordersDb
      .insertInto("orders_gen_always")
      .values({ id: 7000, customer_id: 1 })
      .overridingSystemValue()
      .returningAll()
      .toSQL()

    expect(insertWithOverride.sql).toContain("OVERRIDING SYSTEM VALUE")
    const result = await run(insertWithOverride)
    expect(result.rows.length).toBe(1)
    expect(result.rows[0].id).toBe(7000)
    expect(result.rows[0].customer_id).toBe(1)
  })
})

describe("PGlite Integration — UPDATE", () => {
  it("UPDATE + WHERE + RETURNING", async () => {
    const q = db
      .update("users")
      .set({ active: false })
      .where(({ users }) => users.name.eq("Bob"))
      .returning("id", "active")
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(1)
    expect(result.rows[0].active).toBe(false)
  })
})

describe("PGlite Integration — DELETE", () => {
  it("DELETE + WHERE + RETURNING", async () => {
    const q = db
      .deleteFrom("users")
      .where(({ users }) => users.name.eq("Diana"))
      .returning("id")
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(1)
  })
})

describe("PGlite Integration — Advanced Expressions", () => {
  it("CASE expression", async () => {
    const q = db
      .selectFrom("users")
      .select({
        answer: case_().when(sql.lit(true), sql.lit("yes")).else_(sql.lit("no")).end(),
      })
      .toSQL()
    const result = await run(q)
    expect(result.rows[0].answer).toBe("yes")
  })

  it("CAST", async () => {
    const q = db
      .selectFrom("users")
      .select({ num: sql.lit(42).cast<string>("text") })
      .limit(1)
      .toSQL()
    const result = await run(q)
    expect(result.rows[0].num).toBe("42")
  })

  it("EXISTS subquery", async () => {
    const sub = db
      .selectFrom("posts")
      .select("id")
      .where(({ posts }) => posts.userId.eq(1))
    const q = db
      .selectFrom("users")
      .where(() => exists(sub))
      .toSQL()
    const result = await run(q)
    expect(result.rows.length).toBeGreaterThan(0)
  })

  it("CTE (WITH)", async () => {
    const cte = db.selectFrom("users").where(({ users }) => users.active.eq(true))
    const q = db.selectFrom("users").with("active_users", cte).toSQL()
    const result = await run(q)
    expect(result.rows.length).toBeGreaterThan(0)
  })
})

describe("PGlite Integration — Set Operations", () => {
  it("UNION", async () => {
    const q1 = db
      .selectFrom("users")
      .select("name")
      .where(({ users }) => users.id.eq(1))
    const q2 = db
      .selectFrom("users")
      .select("name")
      .where(({ users }) => users.id.eq(2))
    const q = q1.union(q2).toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(2)
  })

  it("INTERSECT", async () => {
    const q1 = db.selectFrom("users").select("name")
    const q2 = db
      .selectFrom("users")
      .select("name")
      .where(({ users }) => users.id.eq(1))
    const q = q1.intersect(q2).toSQL()
    const result = await run(q)
    expect(result.rows.length).toBe(1)
  })
})
