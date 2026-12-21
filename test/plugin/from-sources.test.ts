import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import type { Driver, Row } from "../../src/driver/types.ts"
import {
  caslAuthz,
  dataMasking,
  defineSchema,
  integer,
  jsonb,
  multiTenant,
  serial,
  softDelete,
  sumak,
  text,
  timestamp,
} from "../../src/index.ts"
import { mssqlDialect } from "../../src/mssql.ts"
import { generateSeries, jsonElements, pgDialect } from "../../src/pg.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    orders: {
      id: serial().primaryKey(),
      ownerId: integer(),
      parentId: integer(),
      tenant_id: integer().defaultTo(0),
      items: jsonb<string[]>().notNull(),
      total: integer().notNull(),
      deleted_at: timestamp(),
    },
    plans: { id: serial().primaryKey(), email: text(), labels: jsonb<string[]>() },
  },
})

const ability = (() => {
  const b = new AbilityBuilder(createMongoAbility)
  b.can("read", "Order", { ownerId: 1 })
  return b.build()
})()

const plugins: Record<string, { plugin: SumakPlugin; predicate: RegExp }> = {
  multiTenant: {
    plugin: multiTenant({ tables: ["orders"], tenantId: () => 9 }),
    predicate: /tenant_id. = [$@]p?\d+/,
  },
  caslAuthz: {
    plugin: caslAuthz({ ability, subjects: { orders: "Order" } }),
    predicate: /ownerId. = [$@]p?\d+/,
  },
  softDelete: { plugin: softDelete({ tables: ["orders"] }), predicate: /deleted_at. IS NULL/ },
}

for (const [name, { plugin, predicate }] of Object.entries(plugins)) {
  describe(`${name} and the sources of a SELECT`, () => {
    const pg = sumak({ dialect: pgDialect(), schema, plugins: [plugin] })
    const mssql = sumak({ dialect: mssqlDialect({ version: 2022 }), schema, plugins: [plugin] })

    it("filters the table a function reads from", () => {
      const query = pg
        .selectFrom("orders")
        .crossJoinLateral(({ orders }) => jsonElements(orders.items, { type: "text" }).as("item"))
        .select("id", "value")
      expect(query.toSQL().sql).toMatch(predicate)
    })

    it("filters a table joined to a function source", () => {
      const query = pg
        .selectFrom(generateSeries(1, 3).as("d", ["n"]))
        .innerJoin("orders", ({ d, orders }) => orders.total.eq(d.n))
        .select("n")
      expect(query.toSQL().sql).toMatch(predicate)
    })

    it("filters a sampled table after the sampling", () => {
      const { sql } = pg
        .tableSample("orders", { method: "bernoulli", percent: 10 })
        .select("id")
        .toSQL()
      expect(sql).toContain('FROM "orders" TABLESAMPLE BERNOULLI (10) WHERE')
      expect(sql).toMatch(predicate)
    })

    it("keeps the hint and the sample inside the derived table of an outer join", () => {
      const hinted = mssql
        .selectFrom("orders", { hints: { mssql: { table: ["NOLOCK"] } } })
        .rightJoin("orders", "o2", ({ orders, o2 }) => orders.id.eq(o2.id))
        .select(({ o2 }) => ({ id: o2.id }))
        .toSQL().sql
      expect(hinted).toMatch(/\(SELECT .*? FROM \[orders\] WITH \(NOLOCK\) WHERE/)
      expect(hinted.match(/NOLOCK/g)).toHaveLength(1)
      const sampled = pg
        .tableSample("orders", { method: "system", percent: 10 })
        .rightJoin("orders", "o2", ({ orders, o2 }) => orders.id.eq(o2.id))
        .select(({ o2 }) => ({ id: o2.id }))
        .toSQL().sql
      expect(sampled).toMatch(/\(SELECT .*? FROM "orders" TABLESAMPLE SYSTEM \(10\) WHERE/)
      expect(sampled.match(/TABLESAMPLE/g)).toHaveLength(1)
    })

    it("filters the seed and the step of a query with SEARCH and CYCLE", () => {
      const { sql } = pg
        .withRecursive(
          "tree",
          pg.selectFrom("orders").select("id"),
          (self) =>
            self
              .selectFrom("tree")
              .innerJoin("orders", ({ tree, orders }) => orders.parentId.eq(tree.id))
              .select(({ orders }) => ({ id: orders.id })),
          {
            search: { by: ["id"], order: "depth", set: "ord" },
            cycle: { columns: ["id"], set: "is_cycle", using: "path" },
          },
        )
        .selectFrom("tree")
        .select("id")
        .toSQL()
      expect(sql.match(new RegExp(predicate, "g"))).toHaveLength(2)
      expect(sql).toContain(
        'SEARCH DEPTH FIRST BY "id" SET "ord" CYCLE "id" SET "is_cycle" USING "path"',
      )
    })
  })
}

describe("withSchema()", () => {
  const db = sumak({ dialect: pgDialect(), schema }).withSchema("app")

  it("prefixes the table and not the function, and keeps the sample", () => {
    expect(
      db
        .selectFrom("orders")
        .crossJoinLateral(({ orders }) => jsonElements(orders.items, { type: "text" }).as("i"))
        .select("value")
        .toSQL().sql,
    ).toBe(
      'SELECT "i"."value" FROM "app"."orders" CROSS JOIN LATERAL jsonb_array_elements_text(CAST("orders"."items" AS jsonb)) AS "i"("value")',
    )
    expect(
      db.tableSample("orders", { method: "system", percent: 1 }).select("id").toSQL().sql,
    ).toBe('SELECT "id" FROM "app"."orders" TABLESAMPLE SYSTEM (1)')
  })
})

describe("dataMasking()", () => {
  const make = (rows: Row[], column: string) => {
    const driver: Driver = mockDriver("pg", {
      async query() {
        return rows.map((r) => ({ ...r }))
      },
      async execute() {
        return { affected: 0 }
      },
    })
    return sumak({
      dialect: pgDialect(),
      driver,
      schema,
      plugins: [dataMasking({ rules: [{ column, mask: "email" }] })],
    })
  }

  it("refuses the elements of a masked column: the mask is for the whole value", async () => {
    const query = make([{ v: "alice@example.com" }], "labels")
      .selectFrom("plans")
      .crossJoinLateral(({ plans }) => jsonElements(plans.labels, { type: "text" }).as("l"))
      .select(({ l }) => ({ v: l.value }))
    await expect(query.many()).rejects.toMatchObject({
      name: "RawResultNotScopedError",
      columns: ["labels"],
      output: "v",
    })
  })

  it("refuses the SEARCH and CYCLE columns that hold several values of a masked column", async () => {
    const db = make([{ path: "{(alice@example.com),(bob@example.com)}", hit: false }], "email")
    const tree = db
      .withRecursive(
        "tree",
        db.selectFrom("plans").select("email"),
        (self) => self.selectFrom("tree").select("email"),
        {
          search: { by: ["email"], order: "depth", set: "ord" },
          cycle: { columns: ["email"], set: "is_cycle", using: "path" },
        },
      )
      .selectFrom("tree")
    await expect(
      tree.select(({ tree: t }) => ({ path: t.path, hit: t.is_cycle })).many(),
    ).rejects.toMatchObject({ columns: ["email"], output: "path" })
    await expect(
      make([{ path: "x" }], "email")
        .withRecursive(
          "tree",
          db.selectFrom("plans").select("email"),
          (self) => self.selectFrom("tree").select("email"),
          { search: { by: ["email"], order: "depth", set: "ord" } },
        )
        .selectFrom("tree")
        .select(({ tree: t }) => ({ path: t.ord }))
        .many(),
    ).rejects.toMatchObject({ columns: ["email"], output: "path" })
  })

  it("returns the CYCLE mark, which holds no value of the masked column", async () => {
    const db = make([{ hit: false }], "email")
    const rows = await db
      .withRecursive(
        "tree",
        db.selectFrom("plans").select("email"),
        (self) => self.selectFrom("tree").select("email"),
        { cycle: { columns: ["email"], set: "is_cycle", using: "path" } },
      )
      .selectFrom("tree")
      .select(({ tree }) => ({ hit: tree.is_cycle }))
      .many()
    expect(rows).toEqual([{ hit: false }])
  })
})
