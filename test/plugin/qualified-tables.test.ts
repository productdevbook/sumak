import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { param } from "../../src/ast/expression.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import type {
  ASTNode,
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  JoinNode,
  MergeNode,
  SelectNode,
  TableRefNode,
  UpdateNode,
} from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { CrossTenantJoinError, InvalidConfigError, RowScopeError } from "../../src/errors.ts"
import {
  audit,
  caslAuthz,
  defaults,
  multiTenant,
  normalizeStrings,
  optimisticLock,
  softDelete,
  subjectType,
  validators,
  withSchema,
} from "../../src/plugin/factories.ts"
import { PluginManager } from "../../src/plugin/plugin-manager.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { integer, serial, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import {
  createDeleteNode,
  createInsertNode,
  createMergeNode,
  createUpdateNode,
} from "../helpers/nodes.ts"

const columns = () => ({
  id: serial().primaryKey(),
  tenant_id: integer(),
  deleted_at: timestamptz(),
  created_at: timestamptz(),
  updated_at: timestamptz(),
  version: integer(),
  name: text(),
})

const schema = defineSchema({
  schemas: ["billing", "archive"],
  tables: {
    "billing.invoices": columns(),
    "archive.invoices": columns(),
    invoices: columns(),
    users: columns(),
  },
}).views(({ db }) => ({
  billingTitles: db.selectFrom("billing.invoices").select("id", "name"),
  archiveTitles: db.selectFrom("archive.invoices").select("id", "name"),
  plainTitles: db.selectFrom("invoices").select("id", "name"),
}))

const ref = (name: string, schemaName?: string, alias?: string): TableRefNode => ({
  type: "table_ref",
  name,
  schema: schemaName,
  alias,
})
const c = (column: string, table?: string): ColumnRefNode => ({ type: "column_ref", column, table })
const eqCols = (left: ExpressionNode, right: ExpressionNode): ExpressionNode => ({
  type: "binary_op",
  op: "=",
  left,
  right,
})
const sel = (from: SelectNode["from"], extra: Partial<SelectNode> = {}): SelectNode => ({
  ...createSelectNode(),
  columns: [{ type: "star" }],
  from,
  ...extra,
})
const join = (
  joinType: JoinNode["joinType"],
  table: JoinNode["table"],
  on?: ExpressionNode,
): JoinNode => ({ type: "join", joinType, table, on })
const sub = (query: SelectNode, alias?: string) => ({ type: "subquery" as const, query, alias })
const upd = (table: TableRefNode, extra: Partial<UpdateNode> = {}): UpdateNode => ({
  ...createUpdateNode(table),
  set: [{ column: "name", value: param(0, "bad") }],
  allRows: true,
  ...extra,
})
const del = (table: TableRefNode, extra: Partial<DeleteNode> = {}): DeleteNode => ({
  ...createDeleteNode(table),
  allRows: true,
  ...extra,
})
const ins = (table: TableRefNode, extra: Partial<InsertNode> = {}): InsertNode => ({
  ...createInsertNode(table),
  columns: ["id", "name"],
  values: [[param(0, 1), param(1, "bad")]],
  ...extra,
})
const merge = (
  target: TableRefNode,
  source: TableRefNode,
  whens: MergeNode["whens"],
): MergeNode => ({
  ...createMergeNode(target, source, "s", eqCols(c("id", "invoices"), c("id", "s"))),
  whens,
})

const users = () => ref("users")
const onUsers = (alias: string) => eqCols(c("id", "users"), c("id", alias))
const writes: MergeNode["whens"] = [
  { type: "matched", action: "update", set: [{ column: "name", value: param(0, "bad") }] },
  { type: "not_matched", columns: ["id", "name"], values: [param(1, 1), param(2, "bad")] },
]

const positions: [name: string, build: (r: TableRefNode) => ASTNode][] = [
  ["select from", (r) => sel(r)],
  ["select from with an alias", (r) => sel({ ...r, alias: "i" })],
  [
    "inner join",
    (r) => sel(users(), { joins: [join("INNER", { ...r, alias: "i" }, onUsers("i"))] }),
  ],
  ["left join", (r) => sel(users(), { joins: [join("LEFT", { ...r, alias: "i" }, onUsers("i"))] })],
  [
    "right join",
    (r) => sel(users(), { joins: [join("RIGHT", { ...r, alias: "i" }, onUsers("i"))] }),
  ],
  ["full join", (r) => sel(users(), { joins: [join("FULL", { ...r, alias: "i" }, onUsers("i"))] })],
  ["cross join", (r) => sel(users(), { joins: [join("CROSS", { ...r, alias: "i" })] })],
  [
    "from preserved by a right join",
    (r) =>
      sel(r, { joins: [join("RIGHT", users(), eqCols(c("id", "invoices"), c("id", "users")))] }),
  ],
  ["derived table", (r) => sel(sub(sel(r), "d"))],
  ["where subquery", (r) => sel(users(), { where: eqCols(c("id"), sub(sel(r))) })],
  ["cte", (r) => ({ ...sel(ref("c")), ctes: [{ name: "c", query: sel(r), recursive: false }] })],
  ["update target", (r) => upd(r)],
  ["update from", (r) => upd(users(), { from: r })],
  [
    "update join",
    (r) => upd(users(), { joins: [join("INNER", { ...r, alias: "i" }, onUsers("i"))] }),
  ],
  ["delete target", (r) => del(r)],
  ["delete using", (r) => del(users(), { using: r })],
  ["insert", (r) => ins(r)],
  [
    "insert select from the table",
    (r) => ins(users(), { values: [], source: sel(r, { columns: [c("id"), c("name")] }) }),
  ],
  [
    "upsert",
    (r) =>
      ins(r, {
        onConflict: {
          columns: ["id"],
          action: { set: [{ column: "name", value: param(2, "bad") }] },
        },
      }),
  ],
  ["merge target", (r) => merge(r, users(), writes)],
  ["merge source", (r) => merge(users(), r, writes)],
]

interface PluginCase {
  name: string
  make: (tables: string[]) => SumakPlugin
  inert: string[]
  only?: string[]
}

const ability = (() => {
  const { can, build } = new AbilityBuilder(createMongoAbility)
  can(["read", "update", "delete"], "Invoice", { tenant_id: 7 })
  return build()
})()
const keyed = <V>(tables: string[], value: V): Record<string, V> =>
  Object.fromEntries(tables.map((table) => [table, value]))

const pluginCases: PluginCase[] = [
  { name: "multiTenant", make: (tables) => multiTenant({ tables, tenantId: 7 }), inert: [] },
  {
    name: "softDelete",
    make: (tables) => softDelete({ tables }),
    inert: ["delete target", "insert", "upsert"],
  },
  {
    name: "caslAuthz",
    make: (tables) => caslAuthz({ ability, subjects: keyed(tables, "Invoice") }),
    inert: ["insert"],
  },
  {
    name: "audit",
    make: (tables) => audit({ tables }),
    inert: [],
    only: ["update target", "insert", "upsert", "merge target"],
  },
  {
    name: "optimisticLock",
    make: (tables) => optimisticLock({ tables, currentVersion: 3 }),
    inert: [],
    only: ["update target", "insert", "upsert"],
  },
  {
    name: "defaults",
    make: (tables) => defaults(keyed(tables, { tenant_id: () => 7 })),
    inert: [],
    only: ["insert", "upsert"],
  },
  {
    name: "validators",
    make: (tables) =>
      validators(keyed(tables, { name: (v: unknown) => v !== "bad" || "bad name" })),
    inert: [],
    only: ["update target", "insert", "upsert"],
  },
  {
    name: "normalizeStrings",
    make: (tables) => normalizeStrings(keyed(tables, { name: "upper" as const })),
    inert: [],
    only: ["update target", "insert", "upsert", "merge target"],
  },
]

type Outcome = { sql: string; params: readonly unknown[] } | { error: string }

function viaSumak(plugins: SumakPlugin[], node: ASTNode): Outcome {
  try {
    const { sql, params } = sumak({ dialect: pgDialect(), schema, plugins }).compile(node)
    return { sql, params }
  } catch (error) {
    return { error: (error as Error).constructor.name }
  }
}

function viaManager(plugins: SumakPlugin[], node: ASTNode): Outcome {
  try {
    const { sql, params } = new PgPrinter().print(new PluginManager(plugins).transformNode(node))
    return { sql, params }
  } catch (error) {
    return { error: (error as Error).constructor.name }
  }
}

function prefixed(outcome: Outcome, schemaName: string, tables: string[]): Outcome {
  if ("error" in outcome) return outcome
  const pattern = new RegExp(`\\b(FROM|JOIN|UPDATE|INTO|USING) "(${tables.join("|")})"`, "g")
  return { ...outcome, sql: outcome.sql.replace(pattern, `$1 "${schemaName}"."$2"`) }
}

function qualifiesFirst(schemaName: string): SumakPlugin {
  const q = (r: TableRefNode): TableRefNode =>
    r.name === "invoices" || r.name === "users" ? { ...r, schema: schemaName } : r
  const source = <S extends { type: string }>(s: S | undefined): S | undefined =>
    s?.type === "table_ref" ? (q(s as unknown as TableRefNode) as unknown as S) : s
  const joins = (list: JoinNode[]): JoinNode[] =>
    list.map((j) => ({ ...j, table: source(j.table)! }))
  return {
    name: "qualifies-first",
    transformNode(node) {
      switch (node.type) {
        case "select":
          return { ...node, from: source(node.from), joins: joins(node.joins) }
        case "update":
          return {
            ...node,
            table: q(node.table),
            from: source(node.from),
            joins: joins(node.joins),
          }
        case "delete":
          return {
            ...node,
            table: q(node.table),
            using: source(node.using),
            joins: joins(node.joins),
          }
        case "insert":
          return { ...node, table: q(node.table) }
        case "merge":
          return { ...node, target: q(node.target), source: source(node.source)! }
        default:
          return node
      }
    },
  }
}

const billing = () => ref("invoices", "billing")
const plain = () => ref("invoices")

describe.each(pluginCases)("$name matches a table by the key the schema gives it", (plugin) => {
  const listed = positions.filter(
    ([name]) => plugin.only === undefined || plugin.only.includes(name),
  )
  const proven = (name: string) => !plugin.inert.includes(name)

  describe.each(listed)("%s", (name, build) => {
    const unfiltered = (node: ASTNode) => viaSumak([], node)

    it("the qualified key filters a qualified reference like the plain key filters a plain one", () => {
      const expected = prefixed(viaSumak([plugin.make(["invoices"])], build(plain())), "billing", [
        "invoices",
      ])
      expect(viaSumak([plugin.make(["billing.invoices"])], build(billing()))).toEqual(expected)
      if (proven(name))
        expect(expected).not.toEqual(prefixed(unfiltered(build(plain())), "billing", ["invoices"]))
    })

    it("the same holds for a plugin built without the schema", () => {
      const expected = prefixed(
        viaManager([plugin.make(["invoices"])], build(plain())),
        "billing",
        ["invoices"],
      )
      expect(viaManager([plugin.make(["billing.invoices"])], build(billing()))).toEqual(expected)
    })

    it.each([
      ["withSchema after the plugin", () => [plugin.make(["invoices"]), withSchema("app")]],
      ["withSchema before the plugin", () => [withSchema("app"), plugin.make(["invoices"])]],
      ["a plugin that qualifies first", () => [qualifiesFirst("app"), plugin.make(["invoices"])]],
    ])("the plain key keeps matching when %s sets the schema", (_, plugins) => {
      const expected = prefixed(viaSumak([plugin.make(["invoices"])], build(plain())), "app", [
        "invoices",
        "users",
      ])
      expect(viaSumak(plugins(), build(plain()))).toEqual(expected)
      if (proven(name))
        expect(expected).not.toEqual(
          prefixed(unfiltered(build(plain())), "app", ["invoices", "users"]),
        )
    })

    it.each([
      ["the plain key", () => plugin.make(["invoices"]), billing],
      ["the plain key", () => plugin.make(["invoices"]), () => ref("invoices", "archive")],
      ["the qualified key", () => plugin.make(["billing.invoices"]), plain],
      [
        "the qualified key",
        () => plugin.make(["billing.invoices"]),
        () => ref("invoices", "archive"),
      ],
    ])("%s leaves a different table of the same name alone", (_, make, table) => {
      expect(viaSumak([make()], build(table()))).toEqual(unfiltered(build(table())))
    })
  })
})

const tenant = (...tables: string[]) =>
  sumak({ dialect: pgDialect(), schema, plugins: [multiTenant({ tables, tenantId: 7 })] })

describe("two tables of one name in different schemas are told apart by alias", () => {
  const joined = (tables: string[]) =>
    tenant(...tables)
      .selectFrom("billing.invoices", "b")
      .innerJoin("archive.invoices", "a", ({ b, a }) => b.id.eq(a.id))
      .select(({ b, a }) => ({ x: b.id, y: a.id }))
      .toSQL()
  const head =
    'SELECT "b"."id" AS "x", "a"."id" AS "y" FROM "billing"."invoices" AS "b" INNER JOIN "archive"."invoices" AS "a" ON '

  it("filters only the listed table, under its own alias", () => {
    expect(joined(["billing.invoices"])).toEqual({
      sql: `${head}("b"."id" = "a"."id") WHERE ("b"."tenant_id" = $1)`,
      params: [7],
    })
    expect(joined(["archive.invoices"])).toEqual({
      sql: `${head}(("b"."id" = "a"."id") AND ("a"."tenant_id" = $1))`,
      params: [7],
    })
  })

  it("filters both when both are listed", () => {
    expect(joined(["billing.invoices", "archive.invoices"])).toEqual({
      sql: `${head}(("b"."id" = "a"."id") AND ("a"."tenant_id" = $1)) WHERE ("b"."tenant_id" = $2)`,
      params: [7, 7],
    })
  })

  it("filters neither when only the plain table is listed", () => {
    expect(joined(["invoices"])).toEqual({ sql: `${head}("b"."id" = "a"."id")`, params: [] })
  })

  it("filters UPDATE ... FROM under the alias of the other table", () => {
    const q = tenant("billing.invoices", "archive.invoices")
      .update("billing.invoices")
      .set({ name: "x" })
      .from("archive.invoices", "a")
      .where(({ invoices, a }) => invoices.id.eq(a.id))
      .toSQL()
    expect(q).toEqual({
      sql: 'UPDATE "billing"."invoices" SET "name" = $1 FROM "archive"."invoices" AS "a" WHERE ((("invoices"."id" = "a"."id") AND ("invoices"."tenant_id" = $2)) AND ("a"."tenant_id" = $3))',
      params: ["x", 7, 7],
    })
  })
})

describe("statements on a qualified table", () => {
  const db = tenant("billing.invoices")

  it.each([
    [
      "select",
      () => db.selectFrom("billing.invoices").select("id").toSQL(),
      'SELECT "id" FROM "billing"."invoices" WHERE ("tenant_id" = $1)',
      [7],
    ],
    [
      "update",
      () =>
        db
          .update("billing.invoices")
          .set({ name: "x" })
          .where(({ invoices }) => invoices.id.eq(1))
          .toSQL(),
      'UPDATE "billing"."invoices" SET "name" = $1 WHERE (("id" = $2) AND ("tenant_id" = $3))',
      ["x", 1, 7],
    ],
    [
      "delete",
      () =>
        db
          .deleteFrom("billing.invoices")
          .where(({ invoices }) => invoices.id.eq(1))
          .toSQL(),
      'DELETE FROM "billing"."invoices" WHERE (("id" = $1) AND ("tenant_id" = $2))',
      [1, 7],
    ],
    [
      "insert",
      () => db.insertInto("billing.invoices").values({ name: "x" }).toSQL(),
      'INSERT INTO "billing"."invoices" ("name", "tenant_id") VALUES ($1, $2)',
      ["x", 7],
    ],
  ])("%s", (_, run, sql, params) => {
    expect(run()).toEqual({ sql, params })
  })

  it("does not filter the plain table of the same name", () => {
    expect(db.selectFrom("invoices").select("id").toSQL().sql).toBe('SELECT "id" FROM "invoices"')
  })
})

describe("multiTenant strict mode with qualified keys", () => {
  const strict = (...tables: string[]) =>
    sumak({
      dialect: pgDialect(),
      schema,
      plugins: [multiTenant({ tables, tenantId: 7, strict: true })],
    })
  const run = (db: ReturnType<typeof strict>) =>
    db
      .selectFrom("billing.invoices", "b")
      .innerJoin("archive.invoices", "a", ({ b, a }) => b.id.eq(a.id))
      .select(({ b }) => ({ x: b.id }))
      .toSQL()

  it("refuses a listed table joined with an unlisted table of the same bare name", () => {
    expect(() => run(strict("billing.invoices"))).toThrow(CrossTenantJoinError)
    expect(() => run(strict("billing.invoices"))).toThrow(
      /archive\.invoices is not in the tenant-aware/,
    )
  })

  it("accepts the join when both are listed", () => {
    expect(run(strict("billing.invoices", "archive.invoices")).params).toEqual([7, 7])
  })
})

describe("views over a qualified table", () => {
  const refused = (table: string) => expect.objectContaining({ name: "RowScopeError", table })
  const select = (
    db: ReturnType<typeof tenant>,
    view: "billingTitles" | "archiveTitles" | "plainTitles",
  ) =>
    db
      .selectFrom(view as "billingTitles")
      .select("id")
      .toSQL()

  it("refuses a view over the listed table", () => {
    expect(() => select(tenant("billing.invoices"), "billingTitles")).toThrow(
      refused("billingTitles"),
    )
    expect(() => select(tenant("invoices"), "plainTitles")).toThrow(refused("plainTitles"))
    expect(() => select(tenant("archive.invoices"), "archiveTitles")).toThrow(RowScopeError)
  })

  it("lets a view over a table of the same bare name through", () => {
    expect(select(tenant("billing.invoices"), "archiveTitles").sql).toBe(
      'SELECT "id" FROM "archiveTitles"',
    )
    expect(select(tenant("billing.invoices"), "plainTitles").sql).toBe(
      'SELECT "id" FROM "plainTitles"',
    )
    expect(select(tenant("invoices"), "billingTitles").sql).toBe('SELECT "id" FROM "billingTitles"')
  })

  it("accepts a named view", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [
        multiTenant({
          tables: ["billing.invoices"],
          tenantId: 7,
          unscopedViews: ["billingTitles"],
        }),
      ],
    })
    expect(select(db, "billingTitles").sql).toBe('SELECT "id" FROM "billingTitles"')
  })

  it("refuses a view over the listed table in a caslAuthz subject too", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [caslAuthz({ ability, subjects: { "billing.invoices": "Invoice" } })],
    })
    expect(() => select(db, "billingTitles")).toThrow(RowScopeError)
  })
})

describe("db.softDelete() and db.restore() on a qualified table", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema,
    plugins: [
      softDelete({ tables: ["billing.invoices"] }),
      multiTenant({ tables: ["billing.invoices"], tenantId: 7 }),
    ],
  })

  it("soft-deletes and restores under the plugins of that table", () => {
    expect(
      db
        .softDelete("billing.invoices")
        .where(({ invoices }) => invoices.id.eq(1))
        .toSQL(),
    ).toEqual({
      sql: 'UPDATE "billing"."invoices" SET "deleted_at" = CURRENT_TIMESTAMP WHERE ((("id" = $1) AND ("deleted_at" IS NULL)) AND ("tenant_id" = $2))',
      params: [1, 7],
    })
    expect(
      db
        .restore("billing.invoices")
        .where(({ invoices }) => invoices.id.eq(1))
        .toSQL(),
    ).toEqual({
      sql: 'UPDATE "billing"."invoices" SET "deleted_at" = NULL WHERE ((("id" = $1) AND ("deleted_at" IS NOT NULL)) AND ("tenant_id" = $2))',
      params: [1, 7],
    })
  })

  it("reads the live rows, the deleted rows, or both", () => {
    expect(db.selectFrom("billing.invoices").select("id").toSQL().sql).toContain(
      '"deleted_at" IS NULL',
    )
    expect(db.selectFrom("billing.invoices").select("id").onlyDeleted().toSQL().sql).toContain(
      '"deleted_at" IS NOT NULL',
    )
    expect(
      db.selectFrom("billing.invoices").select("id").includeDeleted().toSQL().sql,
    ).not.toContain("deleted_at")
  })

  it("refuses a table listed under the other key", () => {
    const plain = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [softDelete({ tables: ["invoices"] })],
    })
    expect(() => plain.softDelete("billing.invoices")).toThrow(InvalidConfigError)
    expect(() => db.softDelete("invoices")).toThrow(InvalidConfigError)
  })
})

describe("the table a hook and a result plugin see", () => {
  const rows = [{ id: 1 }]
  const driver = mockDriver("pg", {
    connection: "single" as const,
    query: async () => rows,
    execute: async () => ({ affected: 1 }),
  })

  it("is the qualified key when the schema defines it", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const seen: (string | undefined)[] = []
    db.hook("select:before", (ctx) => {
      seen.push(ctx.table)
    })
    db.hook("query:after", (ctx) => {
      seen.push(ctx.table)
    })
    db.selectFrom("billing.invoices").select("id").toSQL()
    db.selectFrom("invoices").select("id").toSQL()
    expect(seen).toEqual(["billing.invoices", "billing.invoices", "invoices", "invoices"])
  })

  it("tags the rows of a qualified table by its key", async () => {
    const db = sumak({
      dialect: pgDialect(),
      schema,
      driver,
      plugins: [
        subjectType({ tables: { "billing.invoices": "BillingInvoice", invoices: "Invoice" } }),
      ],
    })
    expect(await db.selectFrom("billing.invoices").select("id").many()).toEqual([
      { id: 1, __typename: "BillingInvoice" },
    ])
    expect(await db.selectFrom("invoices").select("id").many()).toEqual([
      { id: 1, __typename: "Invoice" },
    ])
    expect(await db.selectFrom("archive.invoices").select("id").many()).toEqual([{ id: 1 }])
  })

  it("tags the rows of a plain table that withSchema qualified", async () => {
    const db = sumak({
      dialect: pgDialect(),
      schema,
      driver,
      plugins: [subjectType({ tables: { invoices: "Invoice" } })],
    }).withSchema("app")
    expect(await db.selectFrom("invoices").select("id").many()).toEqual([
      { id: 1, __typename: "Invoice" },
    ])
  })
})
