import { describe, expect, it } from "vitest"

import { namedDb } from "./names-fixture.ts"

describe("INSERT, UPDATE and DELETE print database names", () => {
  it("INSERT columns on every dialect", () => {
    const row = { userName: "a", createdAt: new Date(0) }
    expect(namedDb("pg").insertInto("users").values(row).toSQL().sql).toBe(
      'INSERT INTO "users" ("user_name", "created_at") VALUES ($1, $2)',
    )
    expect(namedDb("mysql").insertInto("users").values(row).toSQL().sql).toBe(
      "INSERT INTO `users` (`user_name`, `created_at`) VALUES (?, ?)",
    )
    expect(namedDb("sqlite").insertInto("users").values(row).toSQL().sql).toBe(
      'INSERT INTO "users" ("user_name", "created_at") VALUES (?, ?)',
    )
    expect(namedDb("mssql").insertInto("users").values(row).toSQL().sql).toBe(
      "INSERT INTO [users] ([user_name], [created_at]) VALUES (@p0, @p1)",
    )
  })

  it("UPDATE SET and WHERE, with a .name() column", () => {
    const q = namedDb("pg")
      .update("users")
      .set({ orgId: 2, nickName: "n" })
      .where(({ users }) => users.userName.eq("a"))
      .toSQL()
    expect(q.sql).toBe('UPDATE "users" SET "org_id" = $1, "nick" = $2 WHERE ("user_name" = $3)')
    expect(q.params).toEqual([2, "n", "a"])
  })

  it("DELETE WHERE", () => {
    expect(
      namedDb("pg")
        .deleteFrom("users")
        .where(({ users }) => users.createdAt.isNull())
        .toSQL().sql,
    ).toBe('DELETE FROM "users" WHERE ("created_at" IS NULL)')
  })
})

describe("RETURNING comes back under the key", () => {
  it.each([
    [
      "pg",
      'INSERT INTO "users" ("user_name") VALUES ($1) RETURNING "id", "user_name" AS "userName"',
    ],
    [
      "sqlite",
      'INSERT INTO "users" ("user_name") VALUES (?) RETURNING "id", "user_name" AS "userName"',
    ],
    [
      "mssql",
      "INSERT INTO [users] ([user_name]) OUTPUT INSERTED.[id], INSERTED.[user_name] AS [userName] VALUES (@p0)",
    ],
  ] as const)("INSERT ... RETURNING on %s", (dialect, sql) => {
    expect(
      namedDb(dialect)
        .insertInto("users")
        .values({ userName: "a" })
        .returning("id", "userName")
        .toSQL().sql,
    ).toBe(sql)
  })

  it.each([
    [
      "pg",
      'INSERT INTO "users" ("user_name") VALUES ($1) RETURNING "id", "user_name" AS "userName", "created_at" AS "createdAt", "org_id" AS "orgId", "nick" AS "nickName"',
    ],
    [
      "sqlite",
      'INSERT INTO "users" ("user_name") VALUES (?) RETURNING "id", "user_name" AS "userName", "created_at" AS "createdAt", "org_id" AS "orgId", "nick" AS "nickName"',
    ],
    [
      "mssql",
      "INSERT INTO [users] ([user_name]) OUTPUT INSERTED.[id], INSERTED.[user_name] AS [userName], INSERTED.[created_at] AS [createdAt], INSERTED.[org_id] AS [orgId], INSERTED.[nick] AS [nickName] VALUES (@p0)",
    ],
  ] as const)("returningAll() expands to aliased keys on %s", (dialect, sql) => {
    expect(
      namedDb(dialect).insertInto("users").values({ userName: "a" }).returningAll().toSQL().sql,
    ).toBe(sql)
  })

  it("UPDATE and DELETE RETURNING, and SQL Server OUTPUT", () => {
    const pgUpdate = namedDb("pg")
      .update("users")
      .set({ orgId: 2 })
      .where(({ users }) => users.id.eq(1))
      .returning("createdAt")
      .toSQL()
    expect(pgUpdate.sql).toBe(
      'UPDATE "users" SET "org_id" = $1 WHERE ("id" = $2) RETURNING "created_at" AS "createdAt"',
    )
    const msDelete = namedDb("mssql")
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .returning("createdAt")
      .toSQL()
    expect(msDelete.sql).toBe(
      "DELETE FROM [users] OUTPUT DELETED.[created_at] AS [createdAt] WHERE ([id] = @p0)",
    )
  })
})

describe("upserts map the conflict target and the excluded row", () => {
  it.each(["pg", "sqlite"] as const)("ON CONFLICT on %s", (dialect) => {
    const q = namedDb(dialect)
      .insertInto("users")
      .values({ userName: "a", orgId: 1 })
      .onConflict(["userName"])
      .doUpdate(({ excluded }) => ({ orgId: excluded.orgId, createdAt: excluded.createdAt }))
      .toSQL()
    expect(q.sql).toBe(
      `INSERT INTO "users" ("user_name", "org_id") VALUES (${dialect === "pg" ? "$1, $2" : "?, ?"}) ON CONFLICT ("user_name") DO UPDATE SET "org_id" = "excluded"."org_id", "created_at" = "excluded"."created_at"`,
    )
  })

  it("ON CONFLICT DO NOTHING with a composite target", () => {
    expect(
      namedDb("pg")
        .insertInto("users")
        .values({ userName: "a" })
        .onConflict(["userName", "orgId"])
        .doNothing()
        .toSQL().sql,
    ).toBe(
      'INSERT INTO "users" ("user_name") VALUES ($1) ON CONFLICT ("user_name", "org_id") DO NOTHING',
    )
  })

  it("ON DUPLICATE KEY UPDATE reads the row alias with the database name", () => {
    const q = namedDb("mysql")
      .insertInto("users")
      .values({ userName: "a", orgId: 1 })
      .onConflict(["userName"])
      .doUpdate(({ excluded }) => ({ orgId: excluded.orgId }))
      .toSQL()
    expect(q.sql).toBe(
      "INSERT INTO `users` (`user_name`, `org_id`) VALUES (?, ?) AS `new` ON DUPLICATE KEY UPDATE `org_id` = `new`.`org_id`",
    )
  })

  it("INSERT ... SELECT maps both lists", () => {
    const db = namedDb("pg")
    const q = db
      .insertInto("users")
      .fromSelect(["userName", "orgId"], db.selectFrom("users").select("userName", "orgId"))
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "users" ("user_name", "org_id") SELECT "user_name" AS "userName", "org_id" AS "orgId" FROM "users"',
    )
  })
})
