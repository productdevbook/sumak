import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, expectTypeOf, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import {
  InvalidArgumentError,
  InvalidExpressionError,
  InvalidParameterError,
  UnsupportedDialectFeatureError,
} from "../../src/errors.ts"
import * as core from "../../src/index.ts"
import { caslAuthz, multiTenant, placeholder, scalar, softDelete } from "../../src/index.ts"
import * as mssqlEntry from "../../src/mssql.ts"
import * as mysqlEntry from "../../src/mysql.ts"
import * as pgEntry from "../../src/pg.ts"
import {
  geography,
  geometry,
  pgDialect,
  point,
  stArea,
  stAsGeoJSON,
  stBoundingBoxOverlaps,
  stContains,
  stCovers,
  stDistance,
  stDWithin,
  stGeomFromGeoJSON,
  stIntersects,
  stKnnDistance,
  stLength,
} from "../../src/pg.ts"
import type { GeoJson } from "../../src/pg.ts"
import type { Expression } from "../../src/query/expression.ts"
import {
  boolean,
  doublePrecision,
  integer,
  jsonb,
  serial,
  text,
  timestamptz,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import * as sqliteEntry from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    shops: {
      id: serial().primaryKey(),
      location: geography("Point", 4326).notNull(),
      maybePlace: geography("Point", 4326),
      area: geometry("Polygon", 4326).notNull(),
      plan: geometry("Polygon", 3857).notNull(),
      route: geography("LineString"),
      plain: geometry(),
      radius: doublePrecision().notNull(),
      geo: jsonb(),
      stops: geography("Point").array(),
      name: text(),
      open: boolean(),
      tenantId: integer(),
      deletedAt: timestamptz(),
    },
    regions: {
      id: serial().primaryKey(),
      border: geography("MultiPolygon").notNull(),
      center: geometry("Point", 4326).notNull(),
    },
  },
})
const db = sumak({ dialect: pgDialect(), schema })
const here = point(29, 41)
const wire = "SRID=4326;POINT(29 41)"
const sqlOf = (query: { toSQL(): { sql: string; params: readonly unknown[] } }) => {
  const { sql, params } = query.toSQL()
  return [sql, params]
}
const shops = db.selectFrom("shops")

describe("the spatial functions", () => {
  it("bind a GeoJSON value with the kind and the SRID of the column", () => {
    expect(
      sqlOf(shops.select("id").where(({ shops }) => stDWithin(shops.location, here, 500))),
    ).toEqual([
      'SELECT "id" FROM "shops" WHERE ST_DWithin("location", $1::geography, $2::float8)',
      [wire, 500],
    ])
    expect(
      sqlOf(
        shops.select("id").where(({ shops }) => stIntersects(shops.plan, point(3228265, 5012341))),
      ),
    ).toEqual([
      'SELECT "id" FROM "shops" WHERE ST_Intersects("plan", $1::geometry)',
      ["SRID=3857;POINT(3228265 5012341)"],
    ])
  })

  it.each([
    ["ST_Contains", stContains],
    ["ST_Covers", stCovers],
    ["ST_Intersects", stIntersects],
  ] as [string, (a: any, b: any) => Expression<boolean>][])(
    "%s takes the value on either side",
    (name, fn) => {
      expect(
        sqlOf(
          shops
            .select("id")
            .where(({ shops }) => fn(shops.area, here))
            .where(({ shops }) => fn(here, shops.area)),
        ),
      ).toEqual([
        `SELECT "id" FROM "shops" WHERE (${name}("area", $1::geometry) AND ${name}($2::geometry, "area"))`,
        [wire, wire],
      ])
    },
  )

  it("print the operators a GiST index serves", () => {
    expect(
      sqlOf(
        shops
          .select("id")
          .where(({ shops }) =>
            stBoundingBoxOverlaps(shops.area, {
              type: "LineString",
              coordinates: [
                [29, 41],
                [30, 42],
              ],
            }),
          )
          .orderBy(({ shops }) => stKnnDistance(shops.location, here))
          .limit(5),
      ),
    ).toEqual([
      'SELECT "id" FROM "shops" WHERE ("area" && $1::geometry) ORDER BY ("location" <-> $2::geography) ASC LIMIT $3',
      ["SRID=4326;LINESTRING(29 41,30 42)", wire, 5],
    ])
  })

  it("measure", () => {
    expect(
      sqlOf(
        shops.select(({ shops }) => ({
          far: stDistance(shops.location, here),
          size: stArea(shops.area),
          long: stLength(shops.route),
        })),
      ),
    ).toEqual([
      'SELECT ST_Distance("location", $1::geography) AS "far", ST_Area("area") AS "size", ST_Length("route") AS "long" FROM "shops"',
      [wire],
    ])
  })

  it("take columns for every argument", () => {
    expect(
      sqlOf(
        db
          .selectFrom("shops")
          .innerJoin("regions", ({ shops, regions }) =>
            stDWithin(shops.location, regions.border, shops.radius),
          )
          .select(({ shops }) => ({ shop: shops.id })),
      ),
    ).toEqual([
      'SELECT "shops"."id" AS "shop" FROM "shops" INNER JOIN "regions" ON ST_DWithin("shops"."location", "regions"."border", "shops"."radius")',
      [],
    ])
  })

  it("write and read GeoJSON", () => {
    expect(
      sqlOf(
        shops
          .select(({ shops }) => ({
            a: stAsGeoJSON(shops.location),
            b: stAsGeoJSON(shops.area, { maxDecimalDigits: 6 }),
          }))
          .where(({ shops }) => stContains(shops.area, stGeomFromGeoJSON('{"type":"Point"}')))
          .where(({ shops }) => stContains(shops.area, stGeomFromGeoJSON(here)))
          .where(({ shops }) => stContains(shops.area, stGeomFromGeoJSON(shops.geo))),
      ),
    ).toEqual([
      'SELECT CAST(ST_AsGeoJSON("location") AS json) AS "a", CAST(ST_AsGeoJSON("area", $1::integer) AS json) AS "b" FROM "shops" WHERE ((ST_Contains("area", ST_GeomFromGeoJSON($2::text)) AND ST_Contains("area", ST_GeomFromGeoJSON($3::text))) AND ST_Contains("area", ST_GeomFromGeoJSON("geo")))',
      [6, '{"type":"Point"}', '{"type":"Point","coordinates":[29,41]}'],
    ])
    for (const digits of [-1, 1.5, Number.NaN]) {
      expect(() =>
        shops.select(({ shops }) => ({ x: stAsGeoJSON(shops.area, { maxDecimalDigits: digits }) })),
      ).toThrow(InvalidArgumentError)
    }
  })

  it("a column is written and compared as well-known text", () => {
    expect(
      sqlOf(
        db
          .update("shops")
          .set({ location: here })
          .where(({ shops }) => shops.location.eq(here)),
      ),
    ).toEqual(['UPDATE "shops" SET "location" = $1 WHERE ("location" = $2)', [wire, wire]])
  })

  it("a list of values is one array with colons, as PostGIS reads it", () => {
    const list = `{"${wire}":"SRID=4326;POINT(1 2)"}`
    expect(
      sqlOf(
        db
          .update("shops")
          .set({ stops: [here, point(1, 2)] })
          .allRows(),
      ),
    ).toEqual(['UPDATE "shops" SET "stops" = $1', [list]])
    expect(
      sqlOf(
        db.insertInto("regions").values(
          [
            { border: { type: "MultiPolygon", coordinates: [] }, center: here },
            { border: { type: "MultiPolygon", coordinates: [] }, center: point(1, 2) },
          ],
          { strategy: "unnest" },
        ),
      ),
    ).toEqual([
      'INSERT INTO "regions" ("border", "center") SELECT * FROM unnest($1::geography[], $2::geometry[])',
      ['{"SRID=4326;MULTIPOLYGON EMPTY":"SRID=4326;MULTIPOLYGON EMPTY"}', list],
    ])
    expect(
      sqlOf(
        sumak({ dialect: pgDialect(), schema, inList: "array" })
          .selectFrom("shops")
          .select("id")
          .where(({ shops }) => shops.plain.in(["POINT(1 2)", "POINT(3 4)"])),
      ),
    ).toEqual([
      'SELECT "id" FROM "shops" WHERE ("plain" = ANY($1::geometry[]))',
      ['{"POINT(1 2)":"POINT(3 4)"}'],
    ])
  })

  it("take a placeholder, encoded when it is filled", () => {
    const query = shops
      .select("id")
      .where(({ shops }) => stDWithin(shops.location, placeholder("at"), placeholder("meters")))
      .toCompiled<{ at: GeoJson; meters: number }>()
    expect(query({ at: here, meters: 100 })).toEqual({
      sql: 'SELECT "id" FROM "shops" WHERE ST_DWithin("location", $1::geography, $2::float8)',
      params: [wire, 100],
    })
    expect(() => query({ at: "POINT(29 41)" as never, meters: 1 })).toThrow(InvalidParameterError)
  })

  it("refuse a bad value, and a value no column gives an SRID", () => {
    expect(() =>
      shops
        .select("id")
        .where(({ shops }) => stDWithin(shops.location, point(200, 41), 5))
        .toSQL(),
    ).toThrow(InvalidParameterError)
    expect(() =>
      shops
        .select("id")
        .where(() => stIntersects(here, here))
        .toSQL(),
    ).toThrow(InvalidExpressionError)
    expect(() =>
      shops
        .select("id")
        .where(({ shops }) => stIntersects(shops.plain as never, here))
        .toSQL(),
    ).toThrow(/takes its SRID from the column/)
  })
})

describe("the row-scoping plugins", () => {
  const { can, build } = new AbilityBuilder(createMongoAbility)
  can("read", "Shop", { open: true })
  const ability = build()

  it("filter a subquery that is an argument", () => {
    const where = (plugins: any[]) => {
      const on = sumak({ dialect: pgDialect(), schema, plugins })
      const place = on.selectFrom("shops").select("location").limit(1)
      return on
        .selectFrom("regions")
        .select("id")
        .where(({ regions }) => stDWithin(regions.border, scalar(place), 5))
        .toSQL().sql
    }
    expect(where([multiTenant({ tables: ["shops"], column: "tenantId", tenantId: 7 })])).toContain(
      'ST_DWithin("border", (SELECT "location" FROM "shops" WHERE ("tenant_id" = $1)',
    )
    expect(where([softDelete({ tables: ["shops"], column: "deletedAt" })])).toContain(
      '(SELECT "location" FROM "shops" WHERE ("deleted_at" IS NULL)',
    )
    expect(where([caslAuthz({ ability, subjects: { shops: "Shop" } })])).toContain(
      '(SELECT "location" FROM "shops" WHERE ("open"',
    )
  })
})

describe("the types", () => {
  it("follow the column", () => {
    shops.select(({ shops }) => {
      expectTypeOf(stDWithin(shops.location, here, 5)).toEqualTypeOf<Expression<boolean>>()
      expectTypeOf(stDWithin(shops.maybePlace, here, 5)).toEqualTypeOf<Expression<boolean | null>>()
      expectTypeOf(stDistance(shops.location, here)).toEqualTypeOf<Expression<number | null>>()
      expectTypeOf(stArea(shops.area)).toEqualTypeOf<Expression<number>>()
      expectTypeOf(stLength(shops.route)).toEqualTypeOf<Expression<number | null>>()
      expectTypeOf(stAsGeoJSON(shops.area)).toEqualTypeOf<Expression<GeoJson>>()
      void (() => {
        // @ts-expect-error a geography and a geometry do not mix
        stIntersects(shops.location, shops.area)
        // @ts-expect-error two SRIDs do not mix
        stIntersects(shops.area, shops.plan)
        // @ts-expect-error ST_Contains has no geography form
        stContains(shops.location, here)
        // @ts-expect-error a text column is no shape
        stArea(shops.name)
        // @ts-expect-error a column without a shape has no known SRID
        stIntersects(shops.plain, here)
        // @ts-expect-error a value is a GeoJSON object
        stDWithin(shops.location, "POINT(29 41)", 5)
        // @ts-expect-error a distance is a number
        stDWithin(shops.location, here, "5")
      })
      return { id: shops.id }
    })
  })
})

const calls: Record<string, (t: any) => Expression<any>> = {
  stDWithin: (t) => stDWithin(t.location, here, 5),
  stDistance: (t) => stDistance(t.location, here),
  stKnnDistance: (t) => stKnnDistance(t.location, here),
  stIntersects: (t) => stIntersects(t.location, here),
  stContains: (t) => stContains(t.area, here),
  stCovers: (t) => stCovers(t.area, here),
  stBoundingBoxOverlaps: (t) => stBoundingBoxOverlaps(t.area, here),
  stArea: (t) => stArea(t.area),
  stLength: (t) => stLength(t.route),
  stAsGeoJSON: (t) => stAsGeoJSON(t.area),
  stGeomFromGeoJSON: () => stGeomFromGeoJSON("{}"),
}

describe("the other databases", () => {
  it.each([
    ["mysql", mysqlDialect()],
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ] as const)("%s refuses every spatial function by name", (_name, dialect) => {
    const on = sumak({ dialect: dialect as Dialect, schema })
    for (const call of Object.values(calls)) {
      const build = () =>
        on
          .selectFrom("shops")
          .select(({ shops }) => ({ x: call(shops) }))
          .toSQL()
      expect(build).toThrow(UnsupportedDialectFeatureError)
      expect(build).toThrow("PostGIS spatial functions")
    }
  })

  it("their entries do not export them", () => {
    for (const name of [...Object.keys(calls), "point"]) {
      expect(typeof (pgEntry as Record<string, unknown>)[name], name).toBe("function")
      for (const other of [core, mysqlEntry, sqliteEntry, mssqlEntry]) {
        expect(name in other, name).toBe(false)
      }
    }
  })
})
