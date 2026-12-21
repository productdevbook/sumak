import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import {
  MissingDriverError,
  NotFoundError,
  TooManyRowsError,
  UnexpectedRowCountError,
} from "../../src/driver/execute.ts"
import type { Driver } from "../../src/driver/types.ts"
import { SumakError } from "../../src/errors.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { integer, serial, text } from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

// ── Fake driver ───────────────────────────────────────────────────
// Records every (sql, params) pair and returns canned rows. No real
// database — tests focus on the builder → driver contract.

function fakeDriver(rows: Record<string, unknown>[] = []): Driver & {
  calls: { kind: "query" | "execute"; sql: string; params: readonly unknown[] }[]
} {
  const calls: { kind: "query" | "execute"; sql: string; params: readonly unknown[] }[] = []
  return mockDriver("pg", {
    calls,
    async query(sql, params) {
      calls.push({ kind: "query", sql, params })
      return rows
    },
    async execute(sql, params) {
      calls.push({ kind: "execute", sql, params })
      return { affected: rows.length || 1 }
    },
  })
}

const TABLES = {
  users: {
    id: serial().primaryKey(),
    name: text().notNull(),
    age: integer(),
  },
}

describe("driver adapter", () => {
  describe("without a driver", () => {
    it("builder methods work; .many/.one/.first/.exec throw MissingDriverError", async () => {
      const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: TABLES }) })
      // Building + SQL still works — no driver needed for that.
      expect(db.selectFrom("users").toSQL().sql).toContain(`FROM "users"`)

      await expect(db.selectFrom("users").many()).rejects.toBeInstanceOf(MissingDriverError)
      await expect(
        db
          .selectFrom("users")
          .where(({ users }) => users.id.eq(1))
          .one(),
      ).rejects.toBeInstanceOf(MissingDriverError)
      await expect(
        db
          .deleteFrom("users")
          .where(({ users }) => users.id.eq(1))
          .exec(),
      ).rejects.toBeInstanceOf(MissingDriverError)
    })
  })

  describe("SELECT", () => {
    it(".many() returns all rows", async () => {
      const driver = fakeDriver([
        { id: 1, name: "Alice", age: 30 },
        { id: 2, name: "Bob", age: 25 },
      ])
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })

      const users = await db.selectFrom("users").selectAll().many()
      expect(users).toHaveLength(2)
      expect(users[0]!.name).toBe("Alice")
      expect(driver.calls).toHaveLength(1)
      expect(driver.calls[0]!.kind).toBe("query")
      expect(driver.calls[0]!.sql).toContain(`FROM "users"`)
    })

    it(".one() returns the single row", async () => {
      const driver = fakeDriver([{ id: 1, name: "Alice" }])
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })

      const u = await db
        .selectFrom("users")
        .selectAll()
        .where(({ users }) => users.id.eq(1))
        .one()
      expect(u.name).toBe("Alice")
      expect(driver.calls[0]!.params).toEqual([1, 2])
    })

    it(".one() on 0 rows throws NotFoundError with the statement and what to do", async () => {
      const db = sumak({
        dialect: pgDialect(),
        driver: fakeDriver([]),
        schema: defineSchema({ tables: TABLES }),
      })

      const error = await db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.id.eq(99))
        .one()
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(NotFoundError)
      expect(error).toBeInstanceOf(UnexpectedRowCountError)
      expect(error).toBeInstanceOf(SumakError)
      const found = error as NotFoundError
      expect(found.code).toBe("SUMAK_ROW_NOT_FOUND")
      expect(found.name).toBe("NotFoundError")
      expect(found.rowCount).toBe(0)
      expect(found.sql).toBe('SELECT "id" FROM "users" WHERE ("id" = $1) LIMIT $2')
      expect(found.message).toBe(
        '.one() found 0 rows for: SELECT "id" FROM "users" WHERE ("id" = $1) LIMIT $2. Use .first() if the row may be missing.',
      )
      expect(found.message).not.toContain("99")
    })

    it(".one() on more than one row throws TooManyRowsError", async () => {
      const driver = fakeDriver([
        { id: 1, name: "Alice" },
        { id: 2, name: "Bob" },
      ])
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })

      const error = await db
        .selectFrom("users")
        .select("id")
        .one()
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(TooManyRowsError)
      expect(error).toBeInstanceOf(UnexpectedRowCountError)
      const many = error as TooManyRowsError
      expect(many.code).toBe("SUMAK_ROW_TOO_MANY")
      expect(many.rowCount).toBe(2)
      expect(many.message).toBe(
        '.one() found 2 rows for: SELECT "id" FROM "users" LIMIT $1. Add .where() or .limit(1), or use .first() to take the first row.',
      )
    })

    it("cuts a long statement at 200 characters in the message and keeps it whole on .sql", async () => {
      const db = sumak({
        dialect: pgDialect(),
        driver: fakeDriver([]),
        schema: defineSchema({ tables: TABLES }),
      })
      const error = (await db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.id.in(Array.from({ length: 100 }, (_, i) => i)))
        .one()
        .catch((e: unknown) => e)) as NotFoundError

      expect(error.sql.length).toBeGreaterThan(200)
      expect(error.message).toContain(`${error.sql.slice(0, 200)}…`)
      expect(error.message).not.toContain(error.sql)
    })

    it(".first() never throws on a count and .many() returns the array", async () => {
      const none = sumak({
        dialect: pgDialect(),
        driver: fakeDriver([]),
        schema: defineSchema({ tables: TABLES }),
      })
      const two = sumak({
        dialect: pgDialect(),
        driver: fakeDriver([{ id: 1 }, { id: 2 }]),
        schema: defineSchema({ tables: TABLES }),
      })

      expect(await none.selectFrom("users").first()).toBeNull()
      expect(await none.selectFrom("users").many()).toEqual([])
      expect(await two.selectFrom("users").first()).toEqual({ id: 1 })
      expect(await two.selectFrom("users").many()).toHaveLength(2)
    })

    it(".first() returns the first row or null", async () => {
      const db1 = sumak({
        dialect: pgDialect(),
        driver: fakeDriver([{ id: 1, name: "Alice" }]),
        schema: defineSchema({ tables: TABLES }),
      })
      const db2 = sumak({
        dialect: pgDialect(),
        driver: fakeDriver([]),
        schema: defineSchema({ tables: TABLES }),
      })

      expect((await db1.selectFrom("users").selectAll().first())?.id).toBe(1)
      expect(await db2.selectFrom("users").first()).toBeNull()
    })
  })

  describe("INSERT / UPDATE / DELETE", () => {
    it(".exec() on INSERT fires driver.execute", async () => {
      const driver = fakeDriver()
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })

      const r = await db.insertInto("users").values({ name: "Alice" }).exec()
      expect(r.affected).toBe(1)
      expect(driver.calls[0]!.kind).toBe("execute")
      expect(driver.calls[0]!.sql).toContain(`INSERT INTO "users"`)
    })

    it("INSERT … RETURNING uses .many() → driver.query", async () => {
      const driver = fakeDriver([{ id: 42, name: "Alice" }])
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })

      const rows = await db.insertInto("users").values({ name: "Alice" }).returning("id").many()
      expect(rows).toEqual([{ id: 42, name: "Alice" }])
      expect(driver.calls[0]!.kind).toBe("query")
      expect(driver.calls[0]!.sql).toContain("RETURNING")
    })

    it("UPDATE … RETURNING .one() returns single row", async () => {
      const driver = fakeDriver([{ id: 1, name: "Bob" }])
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })

      const row = await db
        .update("users")
        .set({ name: "Bob" })
        .where(({ users }) => users.id.eq(1))
        .returningAll()
        .one()
      expect(row.name).toBe("Bob")
    })

    it("DELETE .exec() fires driver.execute + { affected }", async () => {
      const driver = fakeDriver([{}])
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })

      const r = await db
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .exec()
      expect(r.affected).toBe(1)
    })
  })

  describe("result transforms", () => {
    it("result:transform hooks fire between driver.query and caller", async () => {
      const driver = fakeDriver([{ id: 1, name: "alice" }])
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })
      db.hook("result:transform", (rows) =>
        rows.map((r) => ({ ...r, name: String((r as { name: unknown }).name).toUpperCase() })),
      )

      const rows = await db.selectFrom("users").many()
      expect((rows[0] as { name: string }).name).toBe("ALICE")
    })
  })

  describe("Sumak.executeCompiled / executeCompiledNoRows", () => {
    it("executeCompiled runs compiled query through the driver + transforms", async () => {
      const driver = fakeDriver([{ id: 7 }])
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })

      const compiled = db.selectFrom("users").select("id").toSQL()
      const rows = await db.executeCompiled(compiled)
      expect(rows).toEqual([{ id: 7 }])
    })

    it("executeCompiledNoRows uses driver.execute", async () => {
      const driver = fakeDriver()
      const db = sumak({ dialect: pgDialect(), driver, schema: defineSchema({ tables: TABLES }) })

      const r = await db.executeCompiledNoRows({ sql: "SELECT 1", params: [] })
      expect(r.affected).toBe(1)
      expect(driver.calls[0]!.kind).toBe("execute")
    })
  })
})
