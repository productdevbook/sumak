import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { NAME_LIMITS } from "../../src/utils/identifier.ts"
import { MAX_ROWS } from "../../src/utils/limits.ts"

const all = { insert: true, update: true, delete: true }

describe("Dialect.capabilities", () => {
  it("pg", () => {
    expect(pgDialect().capabilities).toEqual({
      maxParameters: 65535,
      maxIdentifierLength: 63,
      identifierLengthUnit: "bytes",
      maxAliasLength: 63,
      maxRowsPerValues: null,
      nativeBoolean: true,
      returning: all,
      upsert: "on-conflict",
      transactionalDdl: true,
    })
  })

  it("mysql", () => {
    expect(mysqlDialect().capabilities).toEqual({
      maxParameters: 65535,
      maxIdentifierLength: 64,
      identifierLengthUnit: "characters",
      maxAliasLength: 255,
      maxRowsPerValues: null,
      nativeBoolean: false,
      returning: { insert: false, update: false, delete: false },
      upsert: "on-duplicate",
      transactionalDdl: false,
    })
  })

  it("mariadb returns rows from UPDATE only from 13.0", () => {
    const before = mysqlDialect({ flavor: "mariadb" }).capabilities
    expect(before.returning).toEqual({ insert: true, update: false, delete: true })
    expect(before.upsert).toBe("on-duplicate")
    expect(before.transactionalDdl).toBe(false)
    expect(before.maxIdentifierLength).toBe(64)
    expect(mysqlDialect({ flavor: "mariadb", version: "13.0" }).capabilities.returning).toEqual(all)
  })

  it("sqlite", () => {
    expect(sqliteDialect().capabilities).toEqual({
      maxParameters: 32766,
      maxIdentifierLength: null,
      identifierLengthUnit: null,
      maxAliasLength: null,
      maxRowsPerValues: null,
      nativeBoolean: false,
      returning: all,
      upsert: "on-conflict",
      transactionalDdl: true,
    })
  })

  it("mssql", () => {
    expect(mssqlDialect().capabilities).toEqual({
      maxParameters: 2098,
      maxIdentifierLength: 128,
      identifierLengthUnit: "characters",
      maxAliasLength: 128,
      maxRowsPerValues: 1000,
      nativeBoolean: false,
      returning: all,
      upsert: "merge",
      transactionalDdl: true,
    })
  })

  it("is frozen, and one object per engine", () => {
    const caps = pgDialect().capabilities
    expect(Object.isFrozen(caps)).toBe(true)
    expect(Object.isFrozen(caps.returning)).toBe(true)
    expect(pgDialect({ version: 17 }).capabilities).toBe(caps)
    expect(() => {
      ;(caps as { maxParameters: number }).maxParameters = 1
    }).toThrow(TypeError)
  })

  it("the limits known by dialect name are those of the dialect", () => {
    for (const { name, capabilities } of [
      pgDialect(),
      mysqlDialect(),
      sqliteDialect(),
      mssqlDialect(),
    ]) {
      const { maxIdentifierLength, maxAliasLength, identifierLengthUnit } = capabilities
      expect(MAX_ROWS[name], name).toBe(capabilities.maxRowsPerValues)
      expect(NAME_LIMITS[name], name).toEqual(
        maxIdentifierLength === null
          ? null
          : {
              name: maxIdentifierLength,
              alias: maxAliasLength,
              bytes: identifierLengthUnit === "bytes",
            },
      )
    }
  })

  it("transactionalDdl on the dialect is the capability", () => {
    for (const d of [pgDialect(), mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      expect(d.transactionalDdl).toBe(d.capabilities.transactionalDdl)
    }
  })

  it("db.dialect.capabilities reads the dialect of the instance", () => {
    const schema = defineSchema({ tables: { t: { id: serial().primaryKey() } } })
    const db = sumak({ dialect: mssqlDialect(), schema })
    expect(db.dialect.capabilities.maxParameters).toBe(2098)
    expect(db.dialect.capabilities.upsert).toBe("merge")
  })
})
