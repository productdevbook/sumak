import { describe, expect, expectTypeOf, it } from "vitest"

import {
  InvalidParameterError,
  InvalidSchemaError,
  ResultDecodeError,
  UnsafeInputError,
} from "../../src/errors.ts"
import * as core from "../../src/index.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { geography, geometry, point } from "../../src/pg.ts"
import type { GeoJson, SpatialShape, SpatialValue } from "../../src/pg.ts"
import type { InferInsertModel, InferSelectModel } from "../../src/schema/types.ts"
import { validateDataType } from "../../src/utils/security.ts"

const codecOf = (shape: SpatialShape, srid = 4326, kind: "geometry" | "geography" = "geometry") =>
  (kind === "geometry" ? geometry(shape, srid) : geography(shape, srid))._def.codec!

type Step = ["byte" | "int" | "double", number]
const int = (n: number): Step => ["int", n]
const doubles = (...ns: number[]): Step[] => ns.map((n) => ["double", n])

/** The hexadecimal text of a well-known binary value. */
function hex(little: boolean, ...steps: Step[]): string {
  return steps
    .map(([kind, n]) => {
      const view = new DataView(new ArrayBuffer(kind === "byte" ? 1 : kind === "int" ? 4 : 8))
      if (kind === "byte") view.setUint8(0, n)
      else if (kind === "int") view.setUint32(0, n, little)
      else view.setFloat64(0, n, little)
      return [...new Uint8Array(view.buffer)].map((b) => b.toString(16).padStart(2, "0")).join("")
    })
    .join("")
    .toUpperCase()
}
const SRID = 0x20000000
const Z = 0x80000000
const M = 0x40000000
const LE: Step = ["byte", 1]
const BE: Step = ["byte", 0]

describe("geometry() and geography()", () => {
  it.each([
    [geometry(), "geometry"],
    [geography(), "geography"],
    [geometry("Point", 4326), "geometry(Point,4326)"],
    [geometry("PolygonZ", 3857), "geometry(PolygonZ,3857)"],
    [geometry("LineString", 0), "geometry(LineString)"],
    [geometry("Geometry", 0), "geometry"],
    [geometry("Geometry", 4326), "geometry(Geometry,4326)"],
    [geography("Point"), "geography(Point,4326)"],
    [geography("MultiPolygon", 4269), "geography(MultiPolygon,4269)"],
  ])("the type is written as PostgreSQL reports it: %#", (column, type) => {
    expect(column._def.dataType).toBe(type)
    expect(column._def.isNotNull).toBe(false)
  })

  it("only a column with a shape has a codec", () => {
    expect(geometry()._def.codec).toBeUndefined()
    expect(geography()._def.codec).toBeUndefined()
    expect(geography("Point")._def.codec?.name).toBe("geography(Point,4326)")
  })

  it("refuse a shape or an SRID PostGIS does not have", () => {
    for (const make of [geometry, geography] as ((...args: any[]) => unknown)[]) {
      for (const shape of ["point", "PointM", "Circle", "Z", "Point,4326); DROP", 1]) {
        expect(() => make(shape, 4326)).toThrow(InvalidSchemaError)
      }
      for (const srid of [-1, 1.5, 1_000_000, Number.NaN, "4326"]) {
        expect(() => make("Point", srid)).toThrow(InvalidSchemaError)
      }
    }
    expect(() => (geometry as (shape: string) => unknown)("Point")).toThrow(InvalidSchemaError)
    expect(() => geography("Point", 0)).toThrow(InvalidSchemaError)
  })

  it("type the value by the shape, the kind and the SRID", () => {
    const table = {
      hex: geometry(),
      place: geography("Point").notNull(),
      area: geometry("Polygon", 3857),
      any: geometry("Geometry", 4326).notNull(),
      peak: geography("PointZ").notNull(),
    }
    type Row = InferSelectModel<typeof table>
    expectTypeOf<Row["hex"]>().toEqualTypeOf<string | null>()
    expectTypeOf<Row["place"]["type"]>().toEqualTypeOf<"Point">()
    expectTypeOf<Row["place"]["coordinates"]>().toEqualTypeOf<readonly [x: number, y: number]>()
    expectTypeOf<Row["peak"]["coordinates"]>().toEqualTypeOf<
      readonly [x: number, y: number, z: number]
    >()
    expectTypeOf<null>().toExtend<Row["area"]>()
    expectTypeOf<Row["any"]>().toExtend<GeoJson>()

    type Insert = InferInsertModel<typeof table>
    const place: Insert["place"] = { type: "Point", coordinates: [29, 41] }
    const made: Insert["place"] = point(29, 41)
    expect(made).toEqual(place)
    // @ts-expect-error a point has no list of positions
    const list: Insert["place"] = { type: "Point", coordinates: [[29, 41]] }
    // @ts-expect-error the column holds points
    const line: Insert["place"] = { type: "LineString", coordinates: [[29, 41]] }
    // @ts-expect-error the column has a height
    const flat: Insert["peak"] = point(29, 41)
    const other = place as SpatialValue<
      { type: "Point"; coordinates: [number, number] },
      "geometry",
      3857
    >
    // @ts-expect-error a value of another kind and SRID
    const moved: Insert["place"] = other
    expect([list, line, flat, moved]).toHaveLength(4)
  })
})

describe("point()", () => {
  it("makes a GeoJSON point with two or three numbers", () => {
    expect(point(29, 41)).toEqual({ type: "Point", coordinates: [29, 41] })
    expect(point(29, 41, 5)).toEqual({ type: "Point", coordinates: [29, 41, 5] })
    expect("point" in core).toBe(false)
  })
})

describe("writing GeoJSON", () => {
  const ring = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 0],
  ]
  it.each([
    ["Point", { type: "Point", coordinates: [29.5, -41] }, "POINT(29.5 -41)"],
    ["PointZ", { type: "Point", coordinates: [29, 41, 5] }, "POINT Z(29 41 5)"],
    [
      "LineString",
      {
        type: "LineString",
        coordinates: [
          [0, 0],
          [1, 1e-7],
        ],
      },
      "LINESTRING(0 0,1 1e-7)",
    ],
    ["LineString", { type: "LineString", coordinates: [] }, "LINESTRING EMPTY"],
    [
      "Polygon",
      { type: "Polygon", coordinates: [ring, ring] },
      "POLYGON((0 0,4 0,4 4,0 0),(0 0,4 0,4 4,0 0))",
    ],
    [
      "MultiPoint",
      {
        type: "MultiPoint",
        coordinates: [
          [1, 2],
          [3, 4],
        ],
      },
      "MULTIPOINT(1 2,3 4)",
    ],
    [
      "MultiLineString",
      { type: "MultiLineString", coordinates: [ring] },
      "MULTILINESTRING((0 0,4 0,4 4,0 0))",
    ],
    [
      "MultiPolygon",
      { type: "MultiPolygon", coordinates: [[ring]] },
      "MULTIPOLYGON(((0 0,4 0,4 4,0 0)))",
    ],
    [
      "GeometryCollection",
      {
        type: "GeometryCollection",
        geometries: [point(1, 2), { type: "LineString", coordinates: ring }],
      },
      "GEOMETRYCOLLECTION(POINT(1 2),LINESTRING(0 0,4 0,4 4,0 0))",
    ],
    [
      "GeometryCollection",
      { type: "GeometryCollection", geometries: [] },
      "GEOMETRYCOLLECTION EMPTY",
    ],
    ["Geometry", { type: "Point", coordinates: [1, 2] }, "POINT(1 2)"],
  ] as const)("%s %j", (shape, value, text) => {
    expect(codecOf(shape).encode(value, "pg")).toBe(`SRID=4326;${text}`)
  })

  it.each([
    ["Point", "POINT(1 2)"],
    ["Point", null],
    ["Point", []],
    ["Point", { type: "Feature", geometry: point(1, 2) }],
    ["Point", { type: "LineString", coordinates: [] }],
    ["Point", { type: "Point" }],
    ["Point", { type: "Point", coordinates: [] }],
    ["Point", { type: "Point", coordinates: [1] }],
    ["Point", { type: "Point", coordinates: [1, 2, 3] }],
    ["PointZ", { type: "Point", coordinates: [1, 2] }],
    ["Point", { type: "Point", coordinates: ["1", 2] }],
    ["Point", { type: "Point", coordinates: ["1);DROP", 2] }],
    ["Point", { type: "Point", coordinates: [Number.NaN, 2] }],
    ["Point", { type: "Point", coordinates: [Number.POSITIVE_INFINITY, 2] }],
    ["Polygon", { type: "Polygon", coordinates: [[]] }],
    ["Polygon", { type: "Polygon", coordinates: ring }],
    ["GeometryCollection", { type: "GeometryCollection" }],
    ["GeometryCollection", { type: "GeometryCollection", geometries: [null] }],
    ["Geometry", { type: "toString", coordinates: [1, 2] }],
  ] as const)("%s refuses %j", (shape, value) => {
    expect(() => codecOf(shape).encode(value, "pg")).toThrow(InvalidParameterError)
  })

  it("geography takes only positions on the globe, geometry any", () => {
    for (const outside of [point(181, 0), point(0, 91), point(-180.1, 0), point(41, -90.5)]) {
      expect(() => codecOf("Point", 4326, "geography").encode(outside, "pg")).toThrow(
        /longitude from -180 to 180/,
      )
    }
    expect(codecOf("Point", 4326, "geography").encode(point(-180, 90), "pg")).toBe(
      "SRID=4326;POINT(-180 90)",
    )
    expect(codecOf("Point", 3857).encode(point(3228265, 5012341), "pg")).toBe(
      "SRID=3857;POINT(3228265 5012341)",
    )
    expect(codecOf("Point", 0).encode(point(1, 2), "pg")).toBe("SRID=0;POINT(1 2)")
  })
})

describe("reading what PostGIS prints", () => {
  it("a point, as the server writes it", () => {
    expect(
      codecOf("Point").decode("0101000020E61000000000000000003D400000000000804440", "pg"),
    ).toEqual({ type: "Point", coordinates: [29, 41] })
  })

  it.each([
    ["little", true, LE],
    ["big", false, BE],
  ] as const)("every shape, %s-endian", (_name, little, order) => {
    const read = (shape: SpatialShape, ...steps: Step[]) =>
      codecOf(shape).decode(hex(little, ...steps), "pg")
    const head = (type: number): Step[] => [order, int(type + SRID), int(4326)]
    const inner = (type: number): Step[] => [order, int(type)]
    const line = [int(2), ...doubles(1, 2, 3, 4)]
    const pair = [
      [1, 2],
      [3, 4],
    ]
    expect(read("LineString", ...head(2), ...line)).toEqual({
      type: "LineString",
      coordinates: pair,
    })
    expect(read("LineString", ...head(2), int(0))).toEqual({ type: "LineString", coordinates: [] })
    expect(read("Polygon", ...head(3), int(1), ...line)).toEqual({
      type: "Polygon",
      coordinates: [pair],
    })
    expect(
      read(
        "MultiPoint",
        ...head(4),
        int(2),
        ...inner(1),
        ...doubles(1, 2),
        ...inner(1),
        ...doubles(3, 4),
      ),
    ).toEqual({ type: "MultiPoint", coordinates: pair })
    expect(read("MultiLineString", ...head(5), int(1), ...inner(2), ...line)).toEqual({
      type: "MultiLineString",
      coordinates: [pair],
    })
    expect(read("MultiPolygon", ...head(6), int(1), ...inner(3), int(1), ...line)).toEqual({
      type: "MultiPolygon",
      coordinates: [[pair]],
    })
    expect(
      read(
        "GeometryCollection",
        ...head(7),
        int(2),
        ...inner(1),
        ...doubles(1, 2),
        ...inner(2),
        ...line,
      ),
    ).toEqual({
      type: "GeometryCollection",
      geometries: [
        { type: "Point", coordinates: [1, 2] },
        { type: "LineString", coordinates: pair },
      ],
    })
    expect(read("PointZ", order, int(1 + SRID + Z), int(4326), ...doubles(1, 2, 3))).toEqual({
      type: "Point",
      coordinates: [1, 2, 3],
    })
  })

  it("a value without an SRID belongs to a column with the SRID 0", () => {
    const value = hex(true, LE, int(1), ...doubles(1, 2))
    expect(codecOf("Point", 0).decode(value, "pg")).toEqual({ type: "Point", coordinates: [1, 2] })
    expect(() => codecOf("Point", 4326).decode(value, "pg")).toThrow(ResultDecodeError)
  })

  const whole: Step[] = [LE, int(1 + SRID), int(4326), ...doubles(1, 2)]
  it.each([
    ["not text", { type: "Point" }],
    ["GeoJSON text", '{"type":"Point"}'],
    ["nothing", ""],
    ["half a byte", "010"],
    ["a cut value", hex(true, ...whole).slice(0, -2)],
    ["bytes left over", `${hex(true, ...whole)}00`],
    ["another SRID", hex(true, LE, int(1 + SRID), int(3857), ...doubles(1, 2))],
    ["a height", hex(true, LE, int(1 + SRID + Z), int(4326), ...doubles(1, 2, 3))],
    ["a measure", hex(true, LE, int(1 + SRID + M), int(4326), ...doubles(1, 2, 3))],
    ["an empty point", hex(true, LE, int(1 + SRID), int(4326), ...doubles(Number.NaN, Number.NaN))],
    ["a curve", hex(true, LE, int(8 + SRID), int(4326), int(0))],
    ["more positions than bytes", hex(true, LE, int(2 + SRID), int(4326), int(4294967295))],
  ])("refuses %s", (_name, value) => {
    expect(() => codecOf("Point").decode(value, "pg")).toThrow(ResultDecodeError)
  })
})

describe("the type names", () => {
  it("pass the check of a data type, and nothing more does", () => {
    for (const type of [
      "geometry(Point,4326)",
      "geography(PointZ,4326)[]",
      "geometry(LineStringM)",
    ]) {
      expect(() => validateDataType(type)).not.toThrow()
    }
    for (const type of [
      "geometry(Point,4326); DROP TABLE t",
      "geometry(Point,'4326')",
      "geometry(Point 4326)",
      "geometry()x(Point)",
      "varchar(Point,4326)",
      "geometry(Point,4326) --",
    ]) {
      expect(() => validateDataType(type)).toThrow(UnsafeInputError)
    }
  })

  it("are written by the generator with their shape and SRID", () => {
    const code = generateSchemaCode({
      dialect: "pg",
      tables: [
        {
          name: "shops",
          columns: [
            {
              name: "id",
              dataType: "integer",
              nullable: false,
              isPrimaryKey: true,
              isUnique: false,
            },
            {
              name: "location",
              dataType: "geography",
              typeArgs: ["Point", 4326],
              nullable: false,
              isPrimaryKey: false,
              isUnique: false,
            },
          ],
        },
      ],
    })
    expect(code).toContain('import { geography } from "sumak/pg"')
    expect(code).toContain('location: geography("Point", 4326).notNull(),')
  })
})
