import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import type { Row } from "../../src/driver/types.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import { coalesce, jsonAgg, stringAgg } from "../../src/mysql.ts"
import { scalar } from "../../src/query/expression.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text() } },
})
const answering = (row: Row) =>
  sumak({
    dialect: mysqlDialect({ flavor: "mariadb" }),
    schema,
    driver: mockDriver("mysql", {
      query: async () => [{ ...row }],
      execute: async () => ({ affected: 0 }),
    }),
  })
const names = (db: ReturnType<typeof answering>) =>
  db.selectFrom("users").select(({ users }) => ({ names: stringAgg(users.name, ",") }))

const PREFIX = "SET STATEMENT group_concat_max_len=4294967295 FOR "
const packet = 64
const long = "x".repeat(packet - 8)

describe("MariaDB does not cut STRING_AGG without an error", () => {
  it("lifts group_concat_max_len and returns the packet size", () => {
    expect(names(answering({})).toSQL().sql).toBe(
      `${PREFIX}SELECT GROUP_CONCAT(\`name\` SEPARATOR ',') AS \`names\`, @@max_allowed_packet AS \`sumak_packet\` FROM \`users\``,
    )
  })

  it("prefixes a write", () => {
    const db = answering({})
    const insert = db.insertInto("users").fromSelect(
      ["name"],
      db.selectFrom("users").select(({ users }) => ({ name: stringAgg(users.name, ",") })),
    )
    expect(insert.toSQL().sql).toBe(
      `${PREFIX}INSERT INTO \`users\` (\`name\`) SELECT GROUP_CONCAT(\`name\` SEPARATOR ',') AS \`name\` FROM \`users\``,
    )
  })

  it("returns a whole string without the packet size and leaves it unparsed", async () => {
    const db = answering({ names: "[1]", sumak_packet: packet })
    await expect(names(db).many()).resolves.toEqual([{ names: "[1]" }])
  })

  it("refuses a string that reached the packet size", async () => {
    const db = answering({ names: long, sumak_packet: packet })
    const agg = names(db)
    for (const query of [
      agg,
      db.selectFrom(agg.as("t")).select("names"),
      db.selectFrom("users").select({ names: scalar(agg) }),
      db
        .selectFrom("users")
        .select(({ users }) => ({ names: coalesce(stringAgg(users.name, ","), "") })),
      db
        .selectFrom("users")
        .select(({ users }) => ({ names: users.name }))
        .unionAll(agg),
    ]) {
      await expect(query.many()).rejects.toBeInstanceOf(ResultDecodeError)
    }
  })

  it("parses the JSON aggregate next to it", async () => {
    const db = answering({ names: "a,b", ids: "[1,2]", sumak_packet: packet })
    const query = db
      .selectFrom("users")
      .select(({ users }) => ({ names: stringAgg(users.name, ","), ids: jsonAgg(users.id) }))
    await expect(query.many()).resolves.toEqual([{ names: "a,b", ids: [1, 2] }])
  })
})
