import { beforeAll, describe, expect, it } from "vitest"

import { generateDDL } from "../../../src/builder/ddl/db.ts"
import { generateSchemaCode, introspectPg } from "../../../src/introspect/index.ts"
import { diffSchemas } from "../../../src/migrate/diff.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { arrayAgg } from "../../../src/query/functions.ts"
import {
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
} from "../../../src/query/spatial.ts"
import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { geography, geometry } from "../../../src/schema/pg-types.ts"
import { point } from "../../../src/schema/spatial.ts"
import type { GeoJson } from "../../../src/schema/spatial.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { sumak } from "../../../src/sumak.ts"
import { livePgDatabase } from "./live-pg-database.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env

const schema = defineSchema({
  tables: {
    gis_cities: { id: integer().primaryKey(), name: text().notNull() },
    gis_shops: defineTable(
      "gis_shops",
      {
        id: integer().primaryKey(),
        cityId: integer().notNull(),
        location: geography("Point", 4326).notNull(),
        flat: geometry("Point", 4326).notNull(),
      },
      {
        indexes: [
          { name: "gis_shops_location", columns: ["location"], using: "gist" },
          {
            name: "gis_shops_flat",
            columns: [{ column: "flat", opclass: "gist_geometry_ops_nd" }],
            using: "gist",
          },
        ],
      },
    ),
    gis_shapes: {
      id: integer().primaryKey(),
      anything: geometry("Geometry", 4326),
      globe: geography("Geometry", 4326),
      area: geometry("Polygon", 3857),
      route: geography("LineString"),
      peak: geometry("PointZ", 4326),
      unknown: geometry("Point", 0),
      plain: geometry(),
      places: geography("Point").array(),
    },
  },
  relations: ({ many }) => ({
    gis_cities: { shops: many("gis_shops", { from: "id", to: "cityId" }) },
  }),
})

const square = (size: number) =>
  ({
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [size, 0],
        [size, size],
        [0, size],
        [0, 0],
      ],
    ],
  }) as const

const shapes: GeoJson[] = [
  { type: "Point", coordinates: [29.123456789012, -41.5] },
  {
    type: "LineString",
    coordinates: [
      [0, 0],
      [1e-7, 2],
    ],
  },
  { type: "LineString", coordinates: [] },
  square(4),
  {
    type: "MultiPoint",
    coordinates: [
      [1, 2],
      [3, 4],
    ],
  },
  {
    type: "MultiLineString",
    coordinates: [
      [
        [0, 0],
        [1, 1],
      ],
    ],
  },
  { type: "MultiPolygon", coordinates: [square(4).coordinates] },
  { type: "GeometryCollection", geometries: [point(1, 2), square(1)] },
  { type: "GeometryCollection", geometries: [] },
]

describe.skipIf(env?.INTEGRATION_DB !== "1")("a live PostGIS", () => {
  const open = livePgDatabase("sumak_postgis", "postgis")
  const db = () => sumak({ ...open(), schema })

  beforeAll(async () => {
    for (const q of generateDDL(db())) await open().driver.execute(q.sql, q.params)
    await db()
      .insertInto("gis_cities")
      .values([
        { id: 1, name: "a" },
        { id: 2, name: "b" },
      ])
      .exec()
    await db()
      .insertInto("gis_shops")
      .values(
        [point(0, 0), point(0, 0.01), point(0, 1)].map((at, i) => ({
          id: i + 1,
          cityId: i === 2 ? 2 : 1,
          location: at,
          flat: at,
        })),
      )
      .exec()
  })

  it.each(shapes.map((shape, i) => [i, shape] as const))(
    "shape %i comes back as it was written, in both kinds",
    async (i, shape) => {
      const row = await db()
        .insertInto("gis_shapes")
        .values({ id: 100 + i, anything: shape as never, globe: shape as never })
        .returning("anything", "globe")
        .one()
      expect(row).toEqual({ anything: shape, globe: shape })
    },
  )

  it("every column type round trips", async () => {
    const row = await db()
      .insertInto("gis_shapes")
      .values({
        id: 1,
        area: square(1000),
        route: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [0, 1],
          ],
        },
        peak: point(1, 2, 3),
        unknown: point(1, 2),
        plain: "SRID=4326;POINT(29 41)",
        places: [point(1, 2), null as never, point(3, 4)],
      })
      .returningAll()
      .one()
    expect(row).toEqual({
      id: 1,
      anything: null,
      globe: null,
      area: square(1000),
      route: {
        type: "LineString",
        coordinates: [
          [0, 0],
          [0, 1],
        ],
      },
      peak: point(1, 2, 3),
      unknown: point(1, 2),
      plain: "0101000020E61000000000000000003D400000000000804440",
      places: [point(1, 2), null, point(3, 4)],
    })
  })

  it("a list of values goes as one array, and an aggregate comes back as one", async () => {
    const on = sumak({ ...open(), schema, inList: "array" })
    await on
      .insertInto("gis_shapes")
      .values(
        [
          { id: 50, anything: point(1, 2), plain: "SRID=4326;POINT(29 41)" },
          { id: 51, anything: point(3, 4), plain: "SRID=4326;POINT(30 42)" },
        ],
        { strategy: "unnest" },
      )
      .exec()
    const row = await on
      .selectFrom("gis_shapes")
      .select(({ gis_shapes }) => ({ all: arrayAgg(gis_shapes.anything) }))
      .where(({ gis_shapes }) =>
        gis_shapes.plain.in(["SRID=4326;POINT(29 41)", "SRID=4326;POINT(30 42)"]),
      )
      .where(({ gis_shapes }) => gis_shapes.id.gte(50))
      .one()
    expect(row.all).toHaveLength(2)
    expect(row.all).toEqual(expect.arrayContaining([point(1, 2), point(3, 4)]))
  })

  it("a value equals the column", async () => {
    const rows = await db()
      .selectFrom("gis_shops")
      .select("id")
      .where(({ gis_shops }) => gis_shops.location.eq(point(0, 1)))
      .many()
    expect(rows).toEqual([{ id: 3 }])
  })

  it("a relation carries GeoJSON", async () => {
    const rows = await db()
      .selectFrom("gis_cities")
      .select("id")
      .with({ shops: { select: ["location"], orderBy: ({ shops }) => shops.id.asc() } })
      .orderBy("id")
      .many()
    expect(rows).toEqual([
      { id: 1, shops: [{ location: point(0, 0) }, { location: point(0, 0.01) }] },
      { id: 2, shops: [{ location: point(0, 1) }] },
    ])
  })

  it("distances of a geography are in meters, of a geometry in degrees", async () => {
    const near = async (meters: number) =>
      (
        await db()
          .selectFrom("gis_shops")
          .select("id")
          .where(({ gis_shops }) => stDWithin(gis_shops.location, point(0, 0), meters))
          .orderBy("id")
          .many()
      ).map((row) => row.id)
    expect(await near(500)).toEqual([1])
    expect(await near(2000)).toEqual([1, 2])

    const row = await db()
      .selectFrom("gis_shops")
      .select(({ gis_shops: { location, flat } }) => ({
        globe: stDistance(location, point(0, 0)),
        plane: stDistance(flat, point(0, 0)),
        nearest: stKnnDistance(location, point(0, 0)),
        empty: stDistance(flat, { type: "LineString", coordinates: [] }),
      }))
      .where(({ gis_shops }) => gis_shops.id.eq(3))
      .one()
    // One degree of latitude at the equator, on the WGS 84 spheroid.
    expect(row.globe).toBeCloseTo(110574.4, 0)
    expect(row.plane).toBe(1)
    expect(row.nearest).toBeGreaterThan(110000)
    expect(row.empty).toBeNull()
  })

  it("orders by the nearest", async () => {
    const rows = await db()
      .selectFrom("gis_shops")
      .select("id")
      .orderBy(({ gis_shops }) => stKnnDistance(gis_shops.location, point(0, 0.9)))
      .limit(2)
      .many()
    expect(rows).toEqual([{ id: 3 }, { id: 2 }])
  })

  it("the predicates answer as PostGIS defines them", async () => {
    const row = await db()
      .selectFrom("gis_shapes")
      .select(({ gis_shapes: { area, route } }) => ({
        inside: stContains(area, point(5, 5)),
        corner: stContains(area, point(0, 0)),
        covered: stCovers(area, point(0, 0)),
        outside: stIntersects(area, point(2000, 0)),
        touching: stIntersects(area, point(0, 0)),
        box: stBoundingBoxOverlaps(area, point(5, 5)),
        onGlobe: stIntersects(route, point(0, 0.5)),
        valueFirst: stContains(square(5000), area),
      }))
      .where(({ gis_shapes }) => gis_shapes.id.eq(1))
      .one()
    expect(row).toEqual({
      inside: true,
      corner: false,
      covered: true,
      outside: false,
      touching: true,
      box: true,
      onGlobe: true,
      valueFirst: true,
    })
  })

  it("measures an area and a length", async () => {
    const row = await db()
      .selectFrom("gis_shapes")
      .select(({ gis_shapes: { area, route } }) => ({
        area: stArea(area),
        length: stLength(route),
      }))
      .where(({ gis_shapes }) => gis_shapes.id.eq(1))
      .one()
    expect(row.area).toBe(1_000_000)
    expect(row.length).toBeCloseTo(110574.4, 0)
  })

  it("the database makes and reads GeoJSON", async () => {
    const row = await db()
      .selectFrom("gis_shapes")
      .select(({ gis_shapes: { anything } }) => ({
        full: stAsGeoJSON(anything),
        short: stAsGeoJSON(anything, { maxDecimalDigits: 2 }),
        read: stGeomFromGeoJSON('{"type":"Point","coordinates":[1,2]}'),
        object: stGeomFromGeoJSON(point(3, 4)),
      }))
      .where(({ gis_shapes }) => gis_shapes.id.eq(100))
      .one()
    expect(row).toEqual({
      full: { type: "Point", coordinates: [29.123456789, -41.5] },
      short: { type: "Point", coordinates: [29.12, -41.5] },
      read: point(1, 2),
      object: point(3, 4),
    })
  })

  it("a GiST index serves the distance", async () => {
    await open().driver.execute("SET enable_seqscan = off", [])
    const { sql, params } = db()
      .selectFrom("gis_shops")
      .select("id")
      .where(({ gis_shops }) => stDWithin(gis_shops.location, point(0, 0), 500))
      .toSQL()
    const plan = await open().driver.query(`EXPLAIN ${sql}`, params)
    expect(JSON.stringify(plan)).toContain("gis_shops_location")
  })

  it("introspection writes the factories", async () => {
    const code = generateSchemaCode(await introspectPg(open().driver))
    expect(code).toContain('location: geography("Point", 4326).notNull()')
    expect(code).toContain('area: geometry("Polygon", 3857)')
    expect(code).toContain('unknown: geometry("Point", 0)')
    expect(code).toContain('peak: geometry("PointZ", 4326)')
    expect(code).toContain("plain: geometry()")
    expect(code).toContain('opclass: "gist_geometry_ops_nd"')
  })

  it("has no step for the schema that made it", async () => {
    const live = await readLiveSchema(db(), schema)
    expect(diffSchemas(live.before, schema)).toEqual([])
  })
})
