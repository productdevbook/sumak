import type { PGlite } from "@electric-sql/pglite"
import { beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { DbError } from "../../src/errors.ts"
import { softDelete } from "../../src/plugin/factories.ts"
import { sql } from "../../src/query/sql.ts"
import { withReplicas } from "../../src/replicas.ts"
import { serial, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { rejection } from "../helpers/errors.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: {
    people: {
      id: serial().primaryKey(),
      name: text().notNull(),
      deletedAt: timestamptz(),
    },
  },
})

let pg: PGlite
beforeAll(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE people (id SERIAL PRIMARY KEY, name TEXT NOT NULL, "deletedAt" TIMESTAMPTZ);
    INSERT INTO people (name, "deletedAt") VALUES ('Ada', NULL), ('Bob', now());
    CREATE SEQUENCE visits;
  `)
})

/** A server that refuses writes, as a hot standby does: every statement is a read-only transaction. */
function standby(driver: Driver): Driver {
  const { batch: _, copy: __, ...rest } = driver
  return {
    ...rest,
    capabilities: { ...driver.capabilities, copy: false },
    query: (text, params, options) =>
      driver.transaction!((tx) => tx.query(text, params, options), { readOnly: true }),
  }
}

describe("withReplicas() on PostgreSQL", () => {
  const open = () => {
    const driver = pgliteDriver(pg)
    return withReplicas(
      sumak({
        dialect: pgDialect(),
        schema,
        driver,
        plugins: [softDelete({ tables: ["people"], column: "deletedAt" })],
      }),
      [standby(driver)],
    )
  }

  it("reads what the primary wrote, with the filter of softDelete", async () => {
    const db = open()
    const { id } = await db.insertInto("people").values({ name: "Cem" }).returning("id").one()
    expect(await db.replica.selectFrom("people").select("name").orderBy("id").many()).toEqual([
      { name: "Ada" },
      { name: "Cem" },
    ])
    await db
      .softDelete("people")
      .where(({ people }) => people.id.eq(id))
      .exec()
    expect(await db.replica.count("people")).toBe(1)
  })

  it("a function that writes gets past sumak, and the server refuses it", async () => {
    const db = open()
    const error = await rejection(
      db.replica.select(() => ({ n: sql<string>`nextval('visits')` })).one(),
    )
    expect(error).toBeInstanceOf(DbError)
    expect(error).toMatchObject({ nativeCode: "25006" })
  })
})
