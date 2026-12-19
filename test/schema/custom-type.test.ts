import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidSchemaError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { customType, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const citext = customType<{ data: string }>({ dataType: { pg: "citext", mysql: "varchar(255)" } })
const money = customType<{ data: string }>({ dataType: "money" })
const sized = customType<{ data: string; config: number }>({
  dataType: { pg: "bit varying", mysql: "bit" },
})
const wrapped = customType<{ data: { n: number } }>({
  dataType: "text",
  codec: {
    name: "wrapped",
    encode: (v) => JSON.stringify(v),
    decode: (v) => JSON.parse(String(v)) as { n: number },
  },
})

describe("customType()", () => {
  it("is a factory of a nullable column and keeps the builder chain", () => {
    const col = citext().notNull().unique()
    expect(col._def.isNotNull).toBe(true)
    expect(col._def.isUnique).toBe(true)
    expect(col._def.dialectTypes).toEqual({ pg: "citext", mysql: "varchar(255)" })
    expect(citext()._def.isNotNull).toBe(false)
  })

  it("a string dataType is used on every dialect", () => {
    expect(money()._def.dialectTypes).toEqual({
      pg: "money",
      mysql: "money",
      sqlite: "money",
      mssql: "money",
    })
  })

  it("a function dataType gets the config", () => {
    const bits = customType<{ data: string; config: number }>({
      dataType: (n) => ({ pg: `bit(${n})` }),
    })
    expect(bits(8)._def.dialectTypes).toEqual({ pg: "bit(8)" })
    expect(sized).toBeTypeOf("function")
  })

  it("carries the codec", () => {
    expect(wrapped()._def.codec?.name).toBe("wrapped")
    expect(citext()._def.codec).toBeUndefined()
  })

  it.each([
    [undefined, "customType: dataType is required"],
    ["", "customType: dataType is empty"],
    [{}, "customType: dataType names no dialect"],
    [{ oracle: "x" }, 'customType: dataType has no type name for "oracle"'],
    [{ pg: "" }, 'customType: dataType has no type name for "pg"'],
  ])("refuses dataType %j", (dataType, message) => {
    expect(() => customType<{ data: string }>({ dataType: dataType as never })).toThrow(
      InvalidSchemaError,
    )
    expect(() => customType<{ data: string }>({ dataType: dataType as never })).toThrow(message)
  })
})

describe("customType() options and the diff without a dialect", () => {
  it("refuses an option it does not know", () => {
    expect(() => customType({ dataType: "money", encode: String } as never)).toThrow(
      'customType: unknown option "encode"; it takes dataType and codec',
    )
  })

  it("compares the types of every dialect", () => {
    const of = (column: ReturnType<typeof money>) =>
      defineSchema({ tables: { t: { id: integer().primaryKey(), c: column } } })
    const only = (type: string) => customType<{ data: string }>({ dataType: { sqlite: type } })()
    expect(diffSchemas(of(only("real")), of(only("real")))).toEqual([])
    expect(diffSchemas(of(only("real")), of(only("integer")))).toHaveLength(1)
  })
})

describe("a custom column in a schema whose keys differ from the database names", () => {
  const schema = defineSchema({
    casing: "snake_case",
    tables: {
      accounts: {
        id: serial().primaryKey(),
        loginName: citext().notNull(),
        balanceDue: money(),
        nickName: text().name("nick"),
        ownerId: integer(),
      },
    },
  })

  it("compiles a query on every dialect, also where DDL would refuse the type", () => {
    for (const dialect of [pgDialect(), mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      const db = sumak({ dialect, schema })
      expect(() =>
        db
          .selectFrom("accounts")
          .select("loginName")
          .where(({ accounts }) => accounts.loginName.eq("a"))
          .toSQL(),
      ).not.toThrow()
    }
  })

  it("select uses the database name", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    expect(db.selectFrom("accounts").select("loginName").toSQL().sql).toBe(
      'SELECT "login_name" AS "loginName" FROM "accounts"',
    )
  })
})
