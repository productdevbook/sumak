import { describe, it } from "vitest"

import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { assertParity } from "../helpers/parity.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      userName: text().notNull(),
      createdAt: timestamp(),
      orgId: integer(),
      nickName: text().name("nick"),
    },
  },
})

describe("names parity", () => {
  it("SELECT with WHERE and ORDER BY", () => {
    assertParity(
      (db) =>
        db
          .selectFrom("users")
          .select("userName", "nickName")
          .where(({ users }) => users.orgId.eq(1))
          .orderBy("createdAt"),
      schema,
      {
        pg: {
          sql: 'SELECT "user_name" AS "userName", "nick" AS "nickName" FROM "users" WHERE ("org_id" = $1) ORDER BY "created_at" ASC',
          params: [1],
        },
        mysql: {
          sql: "SELECT `user_name` AS `userName`, `nick` AS `nickName` FROM `users` WHERE (`org_id` = ?) ORDER BY `created_at` ASC",
          params: [1],
        },
        sqlite: {
          sql: 'SELECT "user_name" AS "userName", "nick" AS "nickName" FROM "users" WHERE ("org_id" = ?) ORDER BY "created_at" ASC',
          params: [1],
        },
        mssql: {
          sql: "SELECT [user_name] AS [userName], [nick] AS [nickName] FROM [users] WHERE ([org_id] = @p0) ORDER BY [created_at] ASC",
          params: [1],
        },
      },
    )
  })

  it("INSERT", () => {
    assertParity((db) => db.insertInto("users").values({ userName: "a", orgId: 2 }), schema, {
      pg: 'INSERT INTO "users" ("user_name", "org_id") VALUES ($1, $2)',
      mysql: "INSERT INTO `users` (`user_name`, `org_id`) VALUES (?, ?)",
      sqlite: 'INSERT INTO "users" ("user_name", "org_id") VALUES (?, ?)',
      mssql: "INSERT INTO [users] ([user_name], [org_id]) VALUES (@p0, @p1)",
    })
  })

  it("UPDATE", () => {
    assertParity(
      (db) =>
        db
          .update("users")
          .set({ nickName: "n" })
          .where(({ users }) => users.userName.eq("a")),
      schema,
      {
        pg: 'UPDATE "users" SET "nick" = $1 WHERE ("user_name" = $2)',
        mysql: "UPDATE `users` SET `nick` = ? WHERE (`user_name` = ?)",
        sqlite: 'UPDATE "users" SET "nick" = ? WHERE ("user_name" = ?)',
        mssql: "UPDATE [users] SET [nick] = @p0 WHERE ([user_name] = @p1)",
      },
    )
  })
})
