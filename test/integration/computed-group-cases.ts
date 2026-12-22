import { expect } from "vitest"

import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { concat, count, upper } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, varchar } from "../../src/schema/column.ts"
import { withComputed } from "../../src/schema/computed.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

export const groupSchema = withComputed(
  defineSchema({
    tables: {
      cg_people: {
        id: integer().primaryKey(),
        first: varchar(40).notNull(),
        last: varchar(40).notNull(),
        born: integer().notNull(),
      },
    },
  }),
  {
    cg_people: ({ cg_people: p }) => ({
      full: concat(p.first, " ", p.last),
      hundred: p.born.add(100),
      renamed: sql<string>`REPLACE(${p.last}, ${"Love"}, ${"Lace"})`,
    }),
  },
)

export const GROUP_TABLE = [
  "DROP TABLE IF EXISTS cg_people",
  "CREATE TABLE cg_people (id int NOT NULL PRIMARY KEY, first varchar(40) NOT NULL, last varchar(40) NOT NULL, born int NOT NULL)",
  "INSERT INTO cg_people (id, first, last, born) VALUES (1, 'Grace', 'Hopper', 1906), (2, 'Ada', 'Lovelace', 1815), (3, 'Ada', 'Lovelace', 1815)",
]

export interface GroupTarget {
  readonly dialect: Dialect
  readonly driver: Driver
}

const from = (target: GroupTarget) =>
  sumak({ ...target, schema: groupSchema }).selectFrom("cg_people")

const ADA = "Ada Lovelace"
const GRACE = "Grace Hopper"

/** GROUP BY a computed field that binds a value, the same on every database. */
export const GROUP_CASES: Record<string, (target: GroupTarget) => Promise<void>> = {
  "select() before groupBy()": async (target) => {
    const rows = await from(target).select("full").groupBy("full").orderBy("full").many()
    expect(rows).toEqual([{ full: ADA }, { full: GRACE }])
  },
  "groupBy() before select()": async (target) => {
    const rows = await from(target).groupBy("full").select("full").orderBy("full").many()
    expect(rows).toEqual([{ full: ADA }, { full: GRACE }])
  },
  "orderBy() before both": async (target) => {
    const rows = await from(target).orderBy("full", "DESC").groupBy("full").select("full").many()
    expect(rows).toEqual([{ full: GRACE }, { full: ADA }])
  },
  "beside an aggregate, not selected itself": async (target) => {
    const rows = await from(target)
      .select({ n: count() })
      .groupBy("full")
      .orderBy(() => count().desc())
      .many()
    expect(rows).toEqual([{ n: 2 }, { n: 1 }])
  },
  "arithmetic and an sql template": async (target) => {
    const rows = await from(target)
      .groupBy("hundred", "renamed")
      .select("hundred", "renamed")
      .orderBy("hundred")
      .many()
    expect(rows).toEqual([
      { hundred: 1915, renamed: "Lacelace" },
      { hundred: 2006, renamed: "Hopper" },
    ])
  },
  "distinct(), with orderBy() before select()": async (target) => {
    const rows = await from(target).orderBy("full", "DESC").select("full").distinct().many()
    expect(rows).toEqual([{ full: GRACE }, { full: ADA }])
  },
  "HAVING on a field that is not selected": async (target) => {
    const rows = await from(target)
      .select({ n: count() })
      .groupBy("full")
      .having(({ cg_people: p }) => p.full.eq(ADA))
      .many()
    expect(rows).toEqual([{ n: 2 }])
  },
  "copies in the select list, HAVING and ORDER BY": async (target) => {
    const rows = await from(target)
      .select("full")
      .select(({ cg_people: p }) => ({ loud: upper(p.full) }))
      .groupBy("full")
      .having(({ cg_people: p }) => p.full.neq(GRACE))
      .orderBy(({ cg_people: p }) => p.full.desc())
      .many()
    expect(rows).toEqual([{ full: ADA, loud: "ADA LOVELACE" }])
  },
}
