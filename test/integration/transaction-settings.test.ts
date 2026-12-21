import type { PGlite } from "@electric-sql/pglite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: { ts_docs: { tenant_id: integer().notNull(), title: text().notNull() } },
})
const open = (pg: PGlite) => sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })

let pg: PGlite
let db: ReturnType<typeof open>

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE ts_docs (tenant_id int NOT NULL, title text NOT NULL);
    INSERT INTO ts_docs VALUES (1, 'one'), (2, 'two');
    ALTER TABLE ts_docs ENABLE ROW LEVEL SECURITY;
    CREATE POLICY ts_tenant ON ts_docs
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::int);
    CREATE ROLE ts_app;
    GRANT SELECT, INSERT ON ts_docs TO ts_app;
    SET ROLE ts_app;
  `)
  db = open(pg)
})

afterEach(async () => {
  await pg.exec("RESET ROLE")
})

const titles = async (on: typeof db) =>
  (await on.selectFrom("ts_docs").select("title").many()).map((row) => row.title)

describe("row-level security with transaction settings", () => {
  it("shows each transaction its tenant's rows, and none without the setting", async () => {
    expect(await titles(db)).toEqual([])
    expect(await db.transaction(titles, { settings: { "app.tenant_id": 1 } })).toEqual(["one"])
    expect(await db.transaction(titles, { settings: { "app.tenant_id": 2 } })).toEqual(["two"])
    expect(await titles(db)).toEqual([])
    expect(await db.transaction(titles)).toEqual([])
  })

  it("refuses a row of another tenant", async () => {
    const write = db.transaction(
      (trx) => trx.insertInto("ts_docs").values({ tenant_id: 2, title: "x" }).exec(),
      { settings: { "app.tenant_id": 1 } },
    )
    await expect(write).rejects.toMatchObject({
      nativeCode: "42501",
      cause: { message: expect.stringMatching(/row-level security/) },
    })
    expect(await titles(db)).toEqual([])
  })

  it("keeps the setting through a savepoint", async () => {
    const seen = await db.transaction((trx) => trx.transaction(titles), {
      settings: { "app.tenant_id": 2 },
    })
    expect(seen).toEqual(["two"])
  })
})
