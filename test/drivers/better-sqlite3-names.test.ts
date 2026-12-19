import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { audit, multiTenant, optimisticLock, softDelete } from "../../src/plugin/factories.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void }

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    accounts: {
      id: serial().primaryKey(),
      fullName: text().notNull(),
      tenantId: integer().notNull(),
      createdAt: timestamp(),
      updatedAt: timestamp(),
      deletedAt: timestamp(),
      nickName: text().name("nick"),
      loginCount: integer(),
      version: integer(),
    },
    staging: { id: serial().primaryKey(), fullName: text().notNull() },
  },
})

let raw: BetterSqlite3Database & { close(): void }

beforeEach(() => {
  raw = new Database(":memory:")
  for (const q of generateDDL(sumak({ dialect: sqliteDialect(), schema }))) raw.exec(q.sql)
  raw.exec("create unique index accounts_name on accounts (full_name)")
})

afterEach(() => raw.close())

const bare = () => sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })

describe("every statement kind against better-sqlite3, with names that all differ", () => {
  it("insert returning, select, update, upsert and delete return keys", async () => {
    const db = bare()
    const inserted = await db
      .insertInto("accounts")
      .values({ fullName: "Ada", tenantId: 1, nickName: "a", loginCount: 1 })
      .returning("id", "fullName", "nickName")
      .many()
    expect(inserted).toEqual([{ id: 1, fullName: "Ada", nickName: "a" }])
    expect(raw.prepare("select full_name, nick from accounts").all()).toEqual([
      { full_name: "Ada", nick: "a" },
    ])

    const [row] = await db.selectFrom("accounts").selectAll().many()
    expect(row).toMatchObject({ fullName: "Ada", tenantId: 1, nickName: "a", loginCount: 1 })

    await db
      .update("accounts")
      .set({ loginCount: 2 })
      .where(({ accounts }) => accounts.fullName.eq("Ada"))
      .exec()

    const upserted = await db
      .insertInto("accounts")
      .values({ fullName: "Ada", tenantId: 1, loginCount: 9 })
      .onConflict(["fullName"])
      .doUpdate(({ excluded }) => ({ loginCount: excluded.loginCount }))
      .returning("loginCount")
      .many()
    expect(upserted).toEqual([{ loginCount: 9 }])

    const removed = await db
      .deleteFrom("accounts")
      .where(({ accounts }) => accounts.fullName.eq("Ada"))
      .returningAll()
      .many()
    expect(removed[0]).toMatchObject({ fullName: "Ada", loginCount: 9 })
  })

  it("join, CTE, union, derived table and sql template", async () => {
    const db = bare()
    await db.insertInto("accounts").values({ fullName: "Bob", tenantId: 1, loginCount: 3 }).exec()
    await db.insertInto("staging").values({ fullName: "Bob" }).exec()

    expect(
      await db
        .selectFrom("accounts")
        .innerJoin("staging", ({ accounts, staging }) => staging.fullName.eq(accounts.fullName))
        .select(({ accounts, staging }) => ({ a: accounts.loginCount, b: staging.fullName }))
        .many(),
    ).toEqual([{ a: 3, b: "Bob" }])

    expect(
      await db
        .with("c", db.selectFrom("accounts").select("fullName", "loginCount"))
        .selectFrom("c")
        .select("fullName")
        .many(),
    ).toEqual([{ fullName: "Bob" }])

    expect(
      await db
        .selectFrom("accounts")
        .select("fullName")
        .union(db.selectFrom("staging").select("fullName"))
        .orderBy("fullName")
        .many(),
    ).toEqual([{ fullName: "Bob" }])

    expect(
      await db
        .selectFrom(db.selectFrom("accounts").selectAll().as("d"))
        .select("fullName", "tenantId")
        .many(),
    ).toEqual([{ fullName: "Bob", tenantId: 1 }])

    expect(
      await db
        .selectFrom("accounts")
        .select(({ accounts }) => ({ up: sql<string>`upper(${accounts.fullName})` }))
        .many(),
    ).toEqual([{ up: "BOB" }])
  })
})

describe("every plugin against better-sqlite3", () => {
  it("softDelete, multiTenant, audit and optimisticLock find their columns", async () => {
    const db = sumak({
      dialect: sqliteDialect(),
      driver: betterSqlite3Driver(raw),
      schema,
      plugins: [
        softDelete({ tables: ["accounts"] }),
        multiTenant({ tables: ["accounts"], tenantId: 7 }),
        audit({ tables: ["accounts"] }),
        optimisticLock({ tables: ["accounts"], currentVersion: 1 }),
      ],
    })
    await db.insertInto("accounts").values({ fullName: "Cy", tenantId: 7 }).exec()
    const [row] = await db.selectFrom("accounts").selectAll().many()
    expect(row).toMatchObject({ fullName: "Cy", tenantId: 7, version: 1, deletedAt: null })
    expect(row!.createdAt).not.toBeNull()

    await db
      .update("accounts")
      .set({ loginCount: 4 })
      .where(({ accounts }) => accounts.fullName.eq("Cy"))
      .exec()
    const [after] = await db.selectFrom("accounts").selectAll().many()
    expect(after).toMatchObject({ loginCount: 4, version: 2 })
    expect(after!.updatedAt).not.toBeNull()

    const soft = sumak({
      dialect: sqliteDialect(),
      driver: betterSqlite3Driver(raw),
      schema,
      plugins: [
        softDelete({ tables: ["accounts"] }),
        multiTenant({ tables: ["accounts"], tenantId: 7 }),
      ],
    })
    await soft
      .softDelete("accounts")
      .where(({ accounts }) => accounts.fullName.eq("Cy"))
      .exec()
    expect(await soft.selectFrom("accounts").selectAll().many()).toEqual([])
    expect(raw.prepare("select deleted_at from accounts").all()).toEqual([
      { deleted_at: expect.any(String) },
    ])
  })
})
