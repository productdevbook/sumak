import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { bigint, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { dialects } from "../query/fixture.ts"

const BIG = 9007199254740993n

const schema = defineSchema({
  tables: {
    docs: {
      id: serial().primaryKey(),
      title: text(),
      tenant_id: bigint().notNull(),
      seen: timestamp(),
    },
  },
})

const dbOf = (name: keyof typeof dialects, tenantId: unknown) =>
  sumak({ dialect: dialects[name], schema, plugins: [multiTenant({ tables: ["docs"], tenantId })] })

describe("a tenant id on a bigint column", () => {
  it.each(Object.keys(dialects) as (keyof typeof dialects)[])(
    "reaches the driver as its decimal string on %s",
    (name) => {
      const q = dbOf(name, BIG).selectFrom("docs").select("id").toSQL()
      expect(q.params).toEqual(["9007199254740993"])
    },
  )

  it.each(Object.keys(dialects) as (keyof typeof dialects)[])(
    "is read per call and encoded in a compiled query on %s",
    (name) => {
      let current: bigint = BIG
      const query = dbOf(name, () => current)
        .selectFrom("docs")
        .select("id")
        .where(({ docs }) => docs.title.eq(placeholder("title") as never))
        .toCompiled<{ title: string }>()
      expect(query({ title: "a" }).params).toEqual(["a", "9007199254740993"])
      current = 7n
      expect(query({ title: "a" }).params).toEqual(["a", "7"])
    },
  )

  it("is compared as the developer wrote it when a row writes the tenant column", () => {
    const q = dbOf("pg", BIG).insertInto("docs").values({ title: "a", tenant_id: BIG }).toSQL()
    expect(q.params).toEqual(["a", "9007199254740993"])
  })
})
