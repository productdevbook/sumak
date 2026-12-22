import { describe, expect, it } from "vitest"

import { col, param } from "../../src/ast/expression.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { createInsertNode } from "../helpers/nodes.ts"

const tables = {
  users: { id: serial().primaryKey(), userName: text().notNull(), orgId: integer() },
  new: { id: serial().primaryKey(), userName: text().notNull() },
}
const schema = defineSchema({ casing: "snake_case", tables })
const mysql = sumak({ dialect: mysqlDialect(), schema })
const mariadb = sumak({ dialect: mysqlDialect({ flavor: "mariadb" }), schema })

const upsert = (db: typeof mysql) =>
  db
    .insertInto("users")
    .values([
      { userName: "a", orgId: 1 },
      { userName: "b", orgId: 2 },
    ])
    .onConflict(["id"])
    .doUpdate(({ excluded }) => ({ userName: excluded.userName, orgId: excluded.orgId }))

describe("MySQL upsert reads the new row through an alias", () => {
  it("prints the row alias after the VALUES list, with database names, for several rows", () => {
    expect(upsert(mysql).toSQL()).toEqual({
      sql: "INSERT INTO `users` (`user_name`, `org_id`) VALUES (?, ?), (?, ?) AS `new` ON DUPLICATE KEY UPDATE `user_name` = `new`.`user_name`, `org_id` = `new`.`org_id`",
      params: ["a", 1, "b", 2],
    })
  })

  it("MariaDB keeps VALUES()", () => {
    expect(upsert(mariadb as never).toSQL().sql).toBe(
      "INSERT INTO `users` (`user_name`, `org_id`) VALUES (?, ?), (?, ?) ON DUPLICATE KEY UPDATE `user_name` = VALUES(`user_name`), `org_id` = VALUES(`org_id`)",
    )
  })

  it("prints no alias when the update does not read excluded", () => {
    for (const db of [mysql, mariadb as never as typeof mysql]) {
      expect(
        db
          .insertInto("users")
          .values({ userName: "a" })
          .onConflict(["id"])
          .doUpdate({ orgId: 3 })
          .toSQL().sql,
      ).toBe("INSERT INTO `users` (`user_name`) VALUES (?) ON DUPLICATE KEY UPDATE `org_id` = ?")
      expect(
        db.insertInto("users").values({ userName: "a" }).onConflict(["id"]).doNothing().toSQL().sql,
      ).toBe("INSERT INTO `users` (`user_name`) VALUES (?) ON DUPLICATE KEY UPDATE `id` = `id`")
    }
  })

  it("the alias is new_ when the table is called new", () => {
    expect(
      mysql
        .insertInto("new")
        .values({ userName: "a" })
        .onConflict(["id"])
        .doUpdate(({ excluded }) => ({ userName: excluded.userName }))
        .toSQL().sql,
    ).toBe(
      "INSERT INTO `new` (`user_name`) VALUES (?) AS `new_` ON DUPLICATE KEY UPDATE `user_name` = `new_`.`user_name`",
    )
  })

  it("the alias is new_ when the table alias is new", () => {
    const node = {
      ...createInsertNode({ type: "table_ref", name: "users", alias: "new" }),
      columns: ["user_name"],
      values: [[param(0, "a")]],
      onDuplicateKeyUpdate: [{ column: "user_name", value: col("user_name", "excluded") }],
    }
    expect(mysql.compile(node).sql).toBe(
      "INSERT INTO `users` AS `new` (`user_name`) VALUES (?) AS `new_` ON DUPLICATE KEY UPDATE `user_name` = `new_`.`user_name`",
    )
  })

  it("INSERT ... SELECT reads a derived table with the target columns as its column list", () => {
    const q = mysql
      .insertInto("users")
      .fromSelect(["userName", "orgId"], mysql.selectFrom("users").select("userName", "orgId"))
      .onConflict(["id"])
      .doUpdate(({ excluded }) => ({ orgId: excluded.orgId }))
      .toSQL()
    expect(q.sql).toBe(
      "INSERT INTO `users` (`user_name`, `org_id`) SELECT `new`.`user_name`, `new`.`org_id` FROM (SELECT `user_name` AS `userName`, `org_id` AS `orgId` FROM `users`) AS `new` (`user_name`, `org_id`) ON DUPLICATE KEY UPDATE `org_id` = `new`.`org_id`",
    )
  })

  it("INSERT ... SELECT with DoNothing stays a plain select", () => {
    expect(
      mysql
        .insertInto("users")
        .fromSelect(["userName", "orgId"], mysql.selectFrom("users").select("userName", "orgId"))
        .onConflict(["id"])
        .doNothing()
        .toSQL().sql,
    ).toBe(
      "INSERT INTO `users` (`user_name`, `org_id`) SELECT `user_name` AS `userName`, `org_id` AS `orgId` FROM `users` ON DUPLICATE KEY UPDATE `id` = `id`",
    )
  })

  it("MariaDB INSERT ... SELECT keeps VALUES()", () => {
    expect(
      (mariadb as never as typeof mysql)
        .insertInto("users")
        .fromSelect(["userName", "orgId"], mysql.selectFrom("users").select("userName", "orgId"))
        .onConflict(["id"])
        .doUpdate(({ excluded }) => ({ orgId: excluded.orgId }))
        .toSQL().sql,
    ).toBe(
      "INSERT INTO `users` (`user_name`, `org_id`) SELECT `user_name` AS `userName`, `org_id` AS `orgId` FROM `users` ON DUPLICATE KEY UPDATE `org_id` = VALUES(`org_id`)",
    )
  })

  it("a row-scope plugin keeps the alias reads inside its CASE", () => {
    const scoped = sumak({
      dialect: mysqlDialect(),
      schema,
      plugins: [multiTenant({ tables: ["users"], column: "orgId", tenantId: () => 7 })],
    })
    const q = scoped
      .insertInto("users")
      .values({ userName: "a", orgId: 7 })
      .onConflict(["id"])
      .doUpdate(({ excluded }) => ({ userName: excluded.userName }))
      .toSQL()
    expect(q.sql).toBe(
      "INSERT INTO `users` (`user_name`, `org_id`) VALUES (?, ?) AS `new` ON DUPLICATE KEY UPDATE `user_name` = CASE WHEN (`users`.`org_id` = ?) THEN `new`.`user_name` ELSE `users`.`user_name` END",
    )
  })

  it("MariaDB prints RETURNING after the update", () => {
    expect(
      (mariadb as any)
        .insertInto("users")
        .values({ userName: "a" })
        .onConflict(["id"])
        .doUpdate(({ excluded }: any) => ({ userName: excluded.userName }))
        .returning("id")
        .toSQL().sql,
    ).toBe(
      "INSERT INTO `users` (`user_name`) VALUES (?) ON DUPLICATE KEY UPDATE `user_name` = VALUES(`user_name`) RETURNING `id`",
    )
  })

  it("INSERT ... SELECT * and a source that names its own aliases stay unchanged", () => {
    const node = {
      ...createInsertNode({ type: "table_ref", name: "users" }),
      columns: ["user_name", "org_id"],
      source: {
        ...createSelectNode(),
        columns: [{ type: "star" }],
        from: { type: "table_ref", name: "staging" },
      },
      onDuplicateKeyUpdate: [{ column: "org_id", value: col("org_id", "excluded") }],
    }
    expect(mysql.compile(node as never).sql).toBe(
      "INSERT INTO `users` (`user_name`, `org_id`) SELECT `new`.`user_name`, `new`.`org_id` FROM (SELECT * FROM `staging`) AS `new` (`user_name`, `org_id`) ON DUPLICATE KEY UPDATE `org_id` = `new`.`org_id`",
    )
  })

  it("INSERT ... SELECT without a column list falls back to VALUES()", () => {
    const node = {
      ...createInsertNode({ type: "table_ref", name: "users" }),
      source: {
        ...createSelectNode(),
        columns: [{ type: "star" }],
        from: { type: "table_ref", name: "staging" },
      },
      onDuplicateKeyUpdate: [{ column: "org_id", value: col("org_id", "excluded") }],
    }
    expect(mysql.compile(node as never).sql).toBe(
      "INSERT INTO `users` SELECT * FROM `staging` ON DUPLICATE KEY UPDATE `org_id` = VALUES(`org_id`)",
    )
  })
})
