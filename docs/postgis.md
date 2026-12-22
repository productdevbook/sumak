# PostGIS

`sumak/pg` has the column types `geometry` and `geography` and the functions of PostGIS that most programs use. The database needs `CREATE EXTENSION postgis`.

<!-- docs:prelude shops -->

```ts
import { defineSchema, defineTable, serial, sumak, text } from "sumak"
import { geography, geometry, pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: {
    shops: defineTable(
      "shops",
      {
        id: serial().primaryKey(),
        name: text().notNull(),
        location: geography("Point", 4326).notNull(),
        area: geometry("Polygon", 4326).notNull(),
      },
      { indexes: [{ name: "shops_location_idx", columns: ["location"], using: "gist" }] },
    ),
  },
})
// PostgreSQL: CREATE INDEX "shops_location_idx" ON "shops" USING gist ("location")

const db = sumak({ dialect: pgDialect(), schema })
```

A column with a shape reads and writes GeoJSON, an object such as `{ type: "Point", coordinates: [29, 41] }`. `point(longitude, latitude)` makes that one:

```ts
import { point, stContains, stDistance, stDWithin, stKnnDistance } from "sumak/pg"

const here = point(29, 41)

// Within 500 meters
db.selectFrom("shops")
  .select("id")
  .where(({ shops }) => stDWithin(shops.location, here, 500))
  .toSQL()
// SELECT "id" FROM "shops" WHERE ST_DWithin("location", $1::geography, $2::float8)
// params: ["SRID=4326;POINT(29 41)",500]

// The five nearest, in the order the index gives
db.selectFrom("shops")
  .select("id")
  .orderBy(({ shops }) => stKnnDistance(shops.location, here))
  .limit(5)
  .toSQL()
// SELECT "id" FROM "shops" ORDER BY ("location" <-> $1::geography) ASC LIMIT $2
// params: ["SRID=4326;POINT(29 41)",5]

db.selectFrom("shops")
  .select(({ shops }) => ({ meters: stDistance(shops.location, here) }))
  .where(({ shops }) => stContains(shops.area, here))
  .toSQL()
// SELECT ST_Distance("location", $1::geography) AS "meters" FROM "shops" WHERE ST_Contains("area", $2::geometry)
// params: ["SRID=4326;POINT(29 41)","SRID=4326;POINT(29 41)"]
```

| Function                                              | Result                                                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `stDWithin`, `stIntersects`, `stCovers`, `stContains` | `boolean`; `stContains` takes a geometry only, use `stCovers` for a geography                      |
| `stBoundingBoxOverlaps`                               | `boolean`, the operator `&&`                                                                       |
| `stDistance`, `stLength`, `stArea`                    | `number`: meters (square meters for `stArea`) for a geography, the unit of the SRID for a geometry |
| `stKnnDistance`                                       | `number`, the operator `<->`: a GiST index serves an ascending order by it                         |
| `stAsGeoJSON`, `stGeomFromGeoJSON`                    | a GeoJSON object in a result, and a geometry from one                                              |

- The shapes are those of GeoJSON, each also with a `Z`, such as `"PointZ"`. The number is the SRID.
- A geography and a geometry, or two SRIDs, in one call are a type error.
- Coordinates that do not exist, such as a longitude of 200 in a geography, throw `InvalidParameterError`. A stored value that GeoJSON does not have, such as a curve, throws `ResultDecodeError`.
- `geometry()` and `geography()` without a shape read and write the text of PostGIS.
- `sumak introspect` writes the shape and the SRID of a column.
