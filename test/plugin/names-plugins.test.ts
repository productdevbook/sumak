import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidConfigError } from "../../src/errors.ts"
import {
  audit,
  defaults,
  multiTenant,
  optimisticLock,
  softDelete,
  validators,
} from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      userName: text().notNull(),
      tenantId: integer().notNull(),
      deletedAt: timestamp(),
      createdAt: timestamp(),
      updatedAt: timestamp(),
      createdBy: integer(),
      updatedBy: integer(),
      version: integer(),
      email: text(),
    },
    staging: { id: serial().primaryKey(), userName: text().notNull() },
  },
})

const build = (plugins: SumakPlugin[]) => sumak({ dialect: pgDialect(), schema, plugins })

describe("a default column is a database name, found through the name map", () => {
  it("softDelete finds deleted_at under deletedAt", () => {
    const db = build([softDelete({ tables: ["users"] })])
    expect(db.selectFrom("users").select("id").toSQL().sql).toBe(
      'SELECT "id" FROM "users" WHERE ("deleted_at" IS NULL)',
    )
    expect(
      db
        .update("users")
        .set({ userName: "b" })
        .where(({ users }) => users.id.eq(1))
        .toSQL().sql,
    ).toBe('UPDATE "users" SET "user_name" = $1 WHERE (("id" = $2) AND ("deleted_at" IS NULL))')
    expect(
      db
        .softDelete("users")
        .where(({ users }) => users.id.eq(1))
        .toSQL().sql,
    ).toBe(
      'UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND ("deleted_at" IS NULL))',
    )
  })

  it("multiTenant finds tenant_id on select, insert, update and delete", () => {
    const db = build([multiTenant({ tables: ["users"], tenantId: 7 })])
    expect(db.selectFrom("users").select("id").toSQL().sql).toBe(
      'SELECT "id" FROM "users" WHERE ("tenant_id" = $1)',
    )
    expect(
      db
        .update("users")
        .set({ userName: "b" })
        .where(({ users }) => users.id.eq(1))
        .toSQL().sql,
    ).toBe('UPDATE "users" SET "user_name" = $1 WHERE (("id" = $2) AND ("tenant_id" = $3))')
    expect(
      db
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .toSQL().sql,
    ).toBe('DELETE FROM "users" WHERE (("id" = $1) AND ("tenant_id" = $2))')
    expect(
      db
        .insertInto("users")
        .values({ userName: "a", tenantId: 7 })
        .onConflict(["userName"])
        .doUpdate(({ excluded }) => ({ email: excluded.email }))
        .toSQL().sql,
    ).toBe(
      'INSERT INTO "users" ("user_name", "tenant_id") VALUES ($1, $2) ON CONFLICT ("user_name") DO UPDATE SET "email" = "excluded"."email" WHERE ("users"."tenant_id" = $3)',
    )
  })

  it("audit stamps created_at, updated_at and the user columns on insert, update and MERGE", () => {
    const db = build([audit({ tables: ["users"], userId: () => 9 })])
    expect(db.insertInto("users").values({ userName: "a", tenantId: 1 }).toSQL().sql).toBe(
      'INSERT INTO "users" ("user_name", "tenant_id", "created_at", "updated_at", "created_by", "updated_by") VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3, $4)',
    )
    expect(
      db
        .update("users")
        .set({ userName: "b" })
        .where(({ users }) => users.id.eq(1))
        .toSQL().sql,
    ).toBe(
      'UPDATE "users" SET "user_name" = $1, "updated_at" = CURRENT_TIMESTAMP, "updated_by" = $2 WHERE ("id" = $3)',
    )
    expect(
      db
        .mergeInto("users")
        .using("staging", "s", ({ users, s }) => s.userName.eq(users.userName))
        .whenMatched()
        .update(({ s }) => ({ userName: s.userName }))
        .whenNotMatched()
        .insert(({ s }) => ({ userName: s.userName, tenantId: 1 }))
        .toSQL().sql,
    ).toBe(
      'MERGE INTO "users" USING "staging" AS "s" ON ("s"."user_name" = "users"."user_name") WHEN MATCHED THEN UPDATE SET "user_name" = "s"."user_name", "updated_at" = CURRENT_TIMESTAMP, "updated_by" = $1 WHEN NOT MATCHED THEN INSERT ("user_name", "tenant_id", "created_at", "updated_at", "created_by", "updated_by") VALUES ("s"."user_name", $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3, $4)',
    )
  })

  it("optimisticLock finds version", () => {
    const db = build([optimisticLock({ tables: ["users"], currentVersion: 3 })])
    const q = db
      .update("users")
      .set({ userName: "b" })
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).toBe(
      'UPDATE "users" SET "user_name" = $1, "version" = ("version" + 1) WHERE (("id" = $2) AND ("version" = $3))',
    )
  })

  it("throws InvalidConfigError when the table has no such column", () => {
    const tiny = defineSchema({
      casing: "snake_case",
      tables: { t: { id: serial().primaryKey() } },
    })
    const make = () =>
      sumak({ dialect: pgDialect(), schema: tiny, plugins: [softDelete({ tables: ["t"] })] })
    expect(make).toThrow(InvalidConfigError)
    expect(make).toThrow(
      'softDelete: table "t" has no column that prints "deleted_at"; name it with the column option',
    )
  })

  it("throws at db.use() too", () => {
    const db = build([])
    expect(() => db.use(optimisticLock({ tables: ["staging"] }))).toThrow(
      'optimisticLock: table "staging" has no column that prints "version"',
    )
  })

  it("an explicit option is a key, and it wins over the default", () => {
    const db = build([softDelete({ tables: ["users"], column: "createdAt" })])
    expect(db.selectFrom("users").select("id").toSQL().sql).toBe(
      'SELECT "id" FROM "users" WHERE ("created_at" IS NULL)',
    )
  })
})

describe("options that name a column take keys", () => {
  it("defaults() writes the key's database name", () => {
    const db = build([defaults({ users: { createdAt: () => new Date(0) } })])
    expect(db.insertInto("users").values({ userName: "a", tenantId: 1 }).toSQL().sql).toBe(
      'INSERT INTO "users" ("user_name", "tenant_id", "created_at") VALUES ($1, $2, $3)',
    )
  })

  it("validators() reports the key", () => {
    const db = build([validators({ users: { email: (v) => typeof v === "string" || "bad" } })])
    const make = () =>
      db
        .insertInto("users")
        .values({ userName: "a", tenantId: 1, email: 5 as unknown as string })
        .toSQL()
    expect(make).toThrow("users.email: bad")
  })
})
