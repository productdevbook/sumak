import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { audit, multiTenant, optimisticLock, softDelete } from "../../src/plugin/factories.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    nm_accounts: {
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
    nm_staging: {
      id: serial().primaryKey(),
      fullName: text().notNull(),
      seenAt: timestamp(),
    },
  },
})

let pg: PGlite

beforeAll(async () => {
  pg = await sharedPglite()
  await pg.exec(
    "DROP TABLE IF EXISTS nm_accounts CASCADE; DROP TABLE IF EXISTS nm_staging CASCADE;",
  )
  const plain = sumak({ dialect: pgDialect(), schema })
  for (const q of generateDDL(plain)) await pg.exec(q.sql)
  await pg.exec("CREATE UNIQUE INDEX nm_accounts_name ON nm_accounts (full_name)")
})

afterAll(async () => {
  await pg?.exec(
    "DROP TABLE IF EXISTS nm_accounts CASCADE; DROP TABLE IF EXISTS nm_staging CASCADE;",
  )
  await pg?.close()
})

const bare = () => sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })

describe("every statement kind against PGlite, with names that all differ", () => {
  it("the created table holds database names", async () => {
    const { rows } = await pg.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'nm_accounts' ORDER BY ordinal_position",
    )
    expect(rows.map((r) => r.column_name)).toEqual([
      "id",
      "full_name",
      "tenant_id",
      "created_at",
      "updated_at",
      "deleted_at",
      "nick",
      "login_count",
      "version",
    ])
  })

  it("insert returning, select, update, upsert, delete return keys", async () => {
    const db = bare()
    const inserted = await db
      .insertInto("nm_accounts")
      .values({ fullName: "Ada", tenantId: 1, nickName: "a", loginCount: 1 })
      .returning("id", "fullName", "nickName")
      .many()
    expect(inserted).toEqual([{ id: expect.any(Number), fullName: "Ada", nickName: "a" }])

    const all = await db.selectFrom("nm_accounts").selectAll().many()
    expect(all[0]).toMatchObject({ fullName: "Ada", tenantId: 1, nickName: "a", loginCount: 1 })
    expect(Object.keys(all[0]!)).toContain("createdAt")

    await db
      .update("nm_accounts")
      .set({ loginCount: 2 })
      .where(({ nm_accounts }) => nm_accounts.fullName.eq("Ada"))
      .exec()

    const upserted = await db
      .insertInto("nm_accounts")
      .values({ fullName: "Ada", tenantId: 1, loginCount: 9 })
      .onConflict(["fullName"])
      .doUpdate(({ excluded }) => ({ loginCount: excluded.loginCount }))
      .returning("loginCount")
      .many()
    expect(upserted).toEqual([{ loginCount: 9 }])

    const removed = await db
      .deleteFrom("nm_accounts")
      .where(({ nm_accounts }) => nm_accounts.fullName.eq("Ada"))
      .returningAll()
      .many()
    expect(removed[0]).toMatchObject({ fullName: "Ada", loginCount: 9 })
  })

  it("join, CTE, union, derived table and sql template", async () => {
    const db = bare()
    await db
      .insertInto("nm_accounts")
      .values({ fullName: "Bob", tenantId: 1, loginCount: 3 })
      .exec()
    await db.insertInto("nm_staging").values({ fullName: "Bob" }).exec()

    const joined = await db
      .selectFrom("nm_accounts")
      .innerJoin("nm_staging", ({ nm_accounts, nm_staging }) =>
        nm_staging.fullName.eq(nm_accounts.fullName),
      )
      .select(({ nm_accounts, nm_staging }) => ({
        a: nm_accounts.loginCount,
        b: nm_staging.fullName,
      }))
      .many()
    expect(joined).toEqual([{ a: 3, b: "Bob" }])

    const cte = await db
      .with("c", db.selectFrom("nm_accounts").select("fullName", "loginCount"))
      .selectFrom("c")
      .select("fullName")
      .many()
    expect(cte).toEqual([{ fullName: "Bob" }])

    const union = await db
      .selectFrom("nm_accounts")
      .select("fullName")
      .union(db.selectFrom("nm_staging").select("fullName"))
      .orderBy("fullName")
      .many()
    expect(union).toEqual([{ fullName: "Bob" }])

    const derived = await db
      .selectFrom(db.selectFrom("nm_accounts").selectAll().as("d"))
      .select("fullName", "tenantId")
      .many()
    expect(derived).toEqual([{ fullName: "Bob", tenantId: 1 }])

    const templ = await db
      .selectFrom("nm_accounts")
      .select(({ nm_accounts }) => ({ up: sql<string>`upper(${nm_accounts.fullName})` }))
      .many()
    expect(templ).toEqual([{ up: "BOB" }])
  })

  it("MERGE maps the source alias and both lists", async () => {
    const db = bare()
    await pg.exec("DELETE FROM nm_staging")
    await db
      .insertInto("nm_staging")
      .values({ fullName: "Bob", seenAt: new Date(5) })
      .exec()
    await db
      .mergeInto("nm_accounts")
      .using("nm_staging", "s", ({ nm_accounts, s }) => s.fullName.eq(nm_accounts.fullName))
      .whenMatched()
      .update(({ s }) => ({ updatedAt: s.seenAt }))
      .whenNotMatched()
      .insert(({ s }) => ({ fullName: s.fullName, tenantId: 5 }))
      .exec()
    const rows = await db
      .selectFrom("nm_accounts")
      .select("fullName", "updatedAt")
      .where(({ nm_accounts }) => nm_accounts.fullName.eq("Bob"))
      .many()
    expect(rows[0]!.updatedAt).toBeInstanceOf(Date)
  })
})

describe("every plugin against PGlite", () => {
  it("softDelete, multiTenant, audit and optimisticLock find their columns", async () => {
    await pg.exec("DELETE FROM nm_accounts; DELETE FROM nm_staging;")
    const db = sumak({
      dialect: pgDialect(),
      driver: pgliteDriver(pg),
      schema,
      plugins: [
        softDelete({ tables: ["nm_accounts"] }),
        multiTenant({ tables: ["nm_accounts"], tenantId: 7 }),
        audit({ tables: ["nm_accounts"] }),
        optimisticLock({ tables: ["nm_accounts"], currentVersion: 1 }),
      ],
    })
    await db.insertInto("nm_accounts").values({ fullName: "Cy", tenantId: 7 }).exec()
    const [row] = await db.selectFrom("nm_accounts").selectAll().many()
    expect(row).toMatchObject({ fullName: "Cy", tenantId: 7, version: 1 })
    expect(row!.createdAt).toBeInstanceOf(Date)
    expect(row!.deletedAt).toBeNull()

    await db
      .update("nm_accounts")
      .set({ loginCount: 4 })
      .where(({ nm_accounts }) => nm_accounts.fullName.eq("Cy"))
      .exec()
    const [after] = await db.selectFrom("nm_accounts").selectAll().many()
    expect(after).toMatchObject({ loginCount: 4, version: 2 })
    expect(after!.updatedAt).toBeInstanceOf(Date)

    const soft = sumak({
      dialect: pgDialect(),
      driver: pgliteDriver(pg),
      schema,
      plugins: [
        softDelete({ tables: ["nm_accounts"] }),
        multiTenant({ tables: ["nm_accounts"], tenantId: 7 }),
      ],
    })
    await soft
      .softDelete("nm_accounts")
      .where(({ nm_accounts }) => nm_accounts.fullName.eq("Cy"))
      .exec()
    expect(await soft.selectFrom("nm_accounts").selectAll().many()).toEqual([])
    const { rows } = await pg.query<{ deleted_at: Date | null }>(
      "SELECT deleted_at FROM nm_accounts",
    )
    expect(rows[0]!.deleted_at).toBeInstanceOf(Date)
  })
})
