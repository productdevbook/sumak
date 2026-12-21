import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { avg, stringAgg } from "../../src/mysql.ts"
import { scalar } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: mysqlDialect(),
  schema: defineSchema({
    tables: {
      users: { id: serial().primaryKey(), team: integer(), name: text() },
      teams: { id: serial().primaryKey(), members: text() },
    },
  }),
})
const HINT = "/*+ SET_VAR(group_concat_max_len=4294967295) */"

const names = () =>
  db.selectFrom("users").select(({ users }) => ({ members: stringAgg(users.name, ",") }))

describe("MySQL does not cut STRING_AGG at group_concat_max_len", () => {
  it("lifts the limit for the statement", () => {
    expect(names().toSQL().sql).toBe(
      `SELECT ${HINT} GROUP_CONCAT(\`name\` SEPARATOR ',') AS \`members\` FROM \`users\``,
    )
  })

  it("puts the hint on the outer SELECT when the aggregate is in a CTE", () => {
    const q = db.with("c", names()).selectFrom("c").select("members").toSQL()
    expect(q.sql).toBe(
      `WITH \`c\` AS (SELECT GROUP_CONCAT(\`name\` SEPARATOR ',') AS \`members\` FROM \`users\`) SELECT ${HINT} \`members\` FROM \`c\``,
    )
  })

  it("puts it on the first operand of a set operation", () => {
    const q = db
      .selectFrom("teams")
      .select(({ teams }) => ({ members: teams.members }))
      .union(names())
      .toSQL()
    expect(q.sql).toBe(
      `SELECT ${HINT} \`members\` AS \`members\` FROM \`teams\` UNION SELECT GROUP_CONCAT(\`name\` SEPARATOR ',') AS \`members\` FROM \`users\``,
    )
  })

  it("covers INSERT … SELECT, UPDATE and DELETE", () => {
    expect(db.insertInto("teams").fromSelect(["members"], names()).toSQL().sql).toBe(
      `INSERT ${HINT} INTO \`teams\` (\`members\`) SELECT GROUP_CONCAT(\`name\` SEPARATOR ',') AS \`members\` FROM \`users\``,
    )
    expect(
      db
        .update("teams")
        .set({ members: scalar(names()) })
        .where(({ teams }) => teams.id.eq(1))
        .toSQL().sql,
    ).toMatch(/^UPDATE \/\*\+ SET_VAR\(group_concat_max_len=4294967295\) \*\/ `teams` SET /)
    expect(
      db
        .deleteFrom("teams")
        .where(({ teams }) => teams.members.in(names()))
        .toSQL().sql,
    ).toMatch(/^DELETE \/\*\+ SET_VAR\(group_concat_max_len=4294967295\) \*\/ FROM `teams` WHERE /)
  })

  it("covers a raw statement that embeds the aggregate, and the pretty and debug text", () => {
    const inner = "(SELECT GROUP_CONCAT(`name` SEPARATOR ',') AS `members` FROM `users`)"
    expect(db.raw`SELECT ${scalar(names())} AS x`.toSQL().sql).toBe(`SELECT ${HINT} ${inner} AS x`)
    expect(db.raw`SELECT 1 AS x`.toSQL().sql).toBe("SELECT 1 AS x")
    expect(names().toSQL({ pretty: true }).sql).toBe(
      `SELECT ${HINT} GROUP_CONCAT(\`name\` SEPARATOR ',') AS \`members\`\nFROM \`users\``,
    )
    expect(names().toDebugSQL()).toBe(names().toSQL().sql)
  })

  it("leaves the SELECT of a view alone, where the hint does nothing", () => {
    const view = ddl(db).createView("v").asSelect(names().build()).build()
    expect(compileDDL(db, view).sql).toBe(
      "CREATE VIEW `v` AS SELECT GROUP_CONCAT(`name` SEPARATOR ',') AS `members` FROM `users`",
    )
  })

  it("keeps the parameters once", () => {
    const q = names()
      .where(({ users }) => users.id.gt(3))
      .toSQL()
    expect(q.params).toEqual([3])
  })

  it("leaves a statement without the aggregate alone", () => {
    expect(
      db
        .selectFrom("users")
        .select(({ users }) => ({ a: avg(users.id) }))
        .toSQL().sql,
    ).toBe("SELECT AVG(`id`) AS `a` FROM `users`")
  })
})
