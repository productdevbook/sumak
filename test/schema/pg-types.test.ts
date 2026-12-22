import { describe, expect, expectTypeOf, it } from "vitest"

import { InvalidSchemaError } from "../../src/errors.ts"
import * as core from "../../src/index.ts"
import * as mssqlEntry from "../../src/mssql.ts"
import * as mysqlEntry from "../../src/mysql.ts"
import * as pgEntry from "../../src/pg.ts"
import { vectorCodec } from "../../src/schema/codec.ts"
import {
  cidr,
  citext,
  daterange,
  geography,
  geometry,
  inet,
  int4range,
  int8range,
  macaddr,
  numrange,
  tsrange,
  tstzrange,
  tsvector,
  vector,
} from "../../src/schema/pg-types.ts"
import type { InferSelectModel } from "../../src/schema/types.ts"
import * as sqliteEntry from "../../src/sqlite.ts"

describe("PostgreSQL column factories", () => {
  it.each([
    [inet, "inet"],
    [cidr, "cidr"],
    [macaddr, "macaddr"],
    [tsvector, "tsvector"],
    [citext, "citext"],
    [int4range, "int4range"],
    [int8range, "int8range"],
    [numrange, "numrange"],
    [tsrange, "tsrange"],
    [tstzrange, "tstzrange"],
    [daterange, "daterange"],
    [geometry, "geometry"],
    [geography, "geography"],
  ] as const)("%s is a nullable column of its own type", (factory, type) => {
    const col = factory()
    expect(col._def.dataType).toBe(type)
    expect(col._def.isNotNull).toBe(false)
    expect(col._def.codec).toBeUndefined()
  })

  it("vector(n) prints its size and carries a codec of that size", () => {
    const col = vector(1536)
    expect(col._def.dataType).toBe("vector(1536)")
    expect(col._def.codec?.name).toBe("vector(1536)")
    expect(vectorCodec(2).name).toBe("vector(2)")
  })

  it("vector() refuses a size PostgreSQL has no vector of", () => {
    for (const bad of [0, -1, 1.5, 16001, Number.NaN]) {
      expect(() => vector(bad)).toThrow(InvalidSchemaError)
    }
    expect(() => vector(0)).toThrow("vector(): the size must be an integer from 1 to 16000")
  })

  it("selects as string, and a vector as number[]", () => {
    const table = {
      a: inet().notNull(),
      v: vector(3).notNull(),
      r: int4range(),
      tags: citext().notNull().array(),
      vs: vector(2).notNull().array(),
    }
    type Row = InferSelectModel<typeof table>
    expectTypeOf<Row>().toEqualTypeOf<{
      a: string
      v: number[]
      r: string | null
      tags: string[]
      vs: number[][]
    }>()
  })
})

describe("where the factories are exported", () => {
  const names = [
    "cidr",
    "citext",
    "datemultirange",
    "daterange",
    "geography",
    "geometry",
    "inet",
    "int4multirange",
    "int4range",
    "int8multirange",
    "int8range",
    "macaddr",
    "nummultirange",
    "numrange",
    "tsmultirange",
    "tsrange",
    "tstzmultirange",
    "tstzrange",
    "tsvector",
    "vector",
  ]

  it("sumak/pg exports every one, no other entry does", () => {
    for (const name of names) {
      expect(typeof (pgEntry as Record<string, unknown>)[name], name).toBe("function")
      for (const other of [core, mysqlEntry, sqliteEntry, mssqlEntry]) {
        expect(name in other, name).toBe(false)
      }
    }
  })
})
