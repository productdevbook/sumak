import { PGlite } from "@electric-sql/pglite"
import { citext as citextExtension } from "@electric-sql/pglite/contrib/citext"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { customType, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"

type Handle = string & { readonly __brand: "Handle" }

const citext = customType<{ data: string }>({ dataType: { pg: "citext", mysql: "varchar(255)" } })
const tagged = customType<{ data: { tag: string } }>({
  dataType: "text",
  codec: {
    name: "tagged",
    encode: (v) => `tag:${v.tag}`,
    decode: (v) => ({ tag: String(v).slice(4) }),
  },
})

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    ct_accounts: {
      id: serial().primaryKey(),
      loginName: citext().notNull().unique(),
      handleText: text().$type<Handle>().name("handle"),
      labelTag: tagged(),
    },
  },
})

let pg: PGlite

beforeAll(async () => {
  pg = new PGlite({ extensions: { citext: citextExtension } })
  await pg.exec("CREATE EXTENSION citext")
  for (const q of generateDDL(sumak({ dialect: pgDialect(), schema }))) await pg.exec(q.sql)
})

afterAll(async () => {
  await pg?.close()
})

const db = () => sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })

describe("a custom column against PGlite", () => {
  it("creates the column with the declared type under its database name", async () => {
    const { rows } = await pg.query<{ column_name: string; udt_name: string }>(
      "SELECT column_name, udt_name FROM information_schema.columns WHERE table_name = 'ct_accounts' ORDER BY ordinal_position",
    )
    expect(rows).toEqual([
      { column_name: "id", udt_name: "int4" },
      { column_name: "login_name", udt_name: "citext" },
      { column_name: "handle", udt_name: "text" },
      { column_name: "label_tag", udt_name: "text" },
    ])
  })

  it("compares case-insensitively through the citext type", async () => {
    const d = db()
    await d
      .insertInto("ct_accounts")
      .values({ loginName: "Alice", handleText: "h1" as Handle, labelTag: { tag: "x" } })
      .exec()
    const found = await d
      .selectFrom("ct_accounts")
      .select("loginName", "handleText", "labelTag")
      .where(({ ct_accounts }) => ct_accounts.loginName.eq("ALICE"))
      .many()
    expect(found).toEqual([{ loginName: "Alice", handleText: "h1", labelTag: { tag: "x" } }])
  })

  it("the codec encodes on write and decodes on read", async () => {
    const { rows } = await pg.query<{ label_tag: string }>("SELECT label_tag FROM ct_accounts")
    expect(rows).toEqual([{ label_tag: "tag:x" }])
  })
})
