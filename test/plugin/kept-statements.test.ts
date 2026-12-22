import { AsyncLocalStorage } from "node:async_hooks"

import { describe, expect, it } from "vitest"

import type { ASTNode } from "../../src/ast/nodes.ts"
import {
  audit,
  multiTenant,
  queryLimit,
  softDelete,
  withSchema,
} from "../../src/plugin/factories.ts"
import { MultiTenantPlugin } from "../../src/plugin/multi-tenant.ts"
import { PluginManager } from "../../src/plugin/plugin-manager.ts"
import { isStructural } from "../../src/plugin/structural.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { exists } from "../../src/query/expression.ts"
import { withReplicas } from "../../src/replicas.ts"
import { integer, serial, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { CompiledQuery } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"
import { dialects } from "../query/fixture.ts"

const schema = defineSchema({
  tables: {
    docs: {
      id: serial().primaryKey(),
      tenantId: integer().notNull(),
      title: text().notNull(),
      deletedAt: timestamptz(),
      createdAt: timestamptz(),
      updatedAt: timestamptz(),
    },
    notes: {
      id: serial().primaryKey(),
      tenantId: integer().notNull(),
      docId: integer().notNull(),
      body: text(),
    },
    countries: { code: text().primaryKey() },
  },
})

type Name = keyof typeof dialects
// The same query is built for every dialect, so its types are not one dialect's.
type Loose = any

const names = Object.keys(dialects) as Name[]

const tenants = (strict = false): SumakPlugin =>
  multiTenant({
    tables: ["docs", "notes"],
    column: "tenantId",
    tenantId: (context: { tenant: unknown } | undefined) => context?.tenant,
    strict,
  })

const all = (): SumakPlugin[] => [
  tenants(),
  softDelete({ tables: ["docs"], column: "deletedAt" }),
  audit({ tables: ["docs"], createdAt: "createdAt", updatedAt: "updatedAt" }),
  queryLimit({ maxRows: 50 }),
]

/** An instance that counts the printers it makes: a statement whose text is kept makes none. */
function make(name: Name, plugins: SumakPlugin[]): { db: Loose; printers: () => number } {
  let made = 0
  const dialect = {
    ...dialects[name],
    createPrinter() {
      made++
      return dialects[name].createPrinter()
    },
  }
  return { db: sumak({ dialect, schema, plugins } as Loose), printers: () => made }
}

function outcome(compile: () => CompiledQuery): unknown {
  try {
    return compile()
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`
  }
}

type Make = (db: Loose, n: number) => { toSQL(): CompiledQuery }

const queries: Record<string, Make> = {
  "a select": (db, n) =>
    db
      .selectFrom("docs")
      .select("id")
      .where(({ docs }: Loose) => docs.id.eq(n)),
  "a select with the deleted rows": (db, n) =>
    db
      .selectFrom("docs")
      .select("id")
      .includeDeleted()
      .where(({ docs }: Loose) => docs.id.eq(n)),
  "a select of the deleted rows": (db, n) =>
    db
      .selectFrom("docs")
      .select("id")
      .onlyDeleted()
      .where(({ docs }: Loose) => docs.id.eq(n)),
  "a left join": (db, n) =>
    db
      .selectFrom("docs")
      .leftJoin("notes", ({ docs, notes }: Loose) => notes.docId.eq(docs.id))
      .select(({ docs, notes }: Loose) => ({ id: docs.id, body: notes.body }))
      .where(({ docs }: Loose) => docs.id.gt(n)),
  "a right join": (db, n) =>
    db
      .selectFrom("docs")
      .rightJoin("notes", ({ docs, notes }: Loose) => notes.docId.eq(docs.id))
      .select(({ docs, notes }: Loose) => ({ id: docs.id, body: notes.body }))
      .where(({ notes }: Loose) => notes.id.gt(n)),
  "a subquery": (db, n) =>
    db
      .selectFrom("docs")
      .select("id")
      .where(({ docs }: Loose) =>
        exists(
          db
            .selectFrom("notes")
            .select("id")
            .where(({ notes }: Loose) => notes.docId.eq(docs.id).and(notes.id.gt(n))),
        ),
      ),
  "a WITH query": (db, n) =>
    db
      .with(
        "recent",
        db
          .selectFrom("docs")
          .select("id")
          .where(({ docs }: Loose) => docs.id.gt(n)),
      )
      .selectFrom("recent")
      .select("id"),
  "a union": (db) =>
    db.selectFrom("docs").select("id").union(db.selectFrom("notes").select("id")).orderBy("id"),
  "an insert": (db, n) => db.insertInto("docs").values({ title: `t${n}` }),
  "an insert of rows": (db, n) =>
    db.insertInto("notes").values([
      { docId: n, body: "a" },
      { docId: n + 1, body: "b" },
    ]),
  "an insert of a select": (db, n) =>
    db.insertInto("notes").fromSelect(
      ["docId"],
      db
        .selectFrom("docs")
        .select(({ docs }: Loose) => ({ docId: docs.id }))
        .where(({ docs }: Loose) => docs.id.eq(n)),
    ),
  "an upsert": (db, n) =>
    db
      .insertInto("docs")
      .values({ id: n, title: `t${n}` })
      .onConflict(["id"])
      .doUpdate({ title: `u${n}` }),
  "an update": (db, n) =>
    db
      .update("docs")
      .set({ title: `t${n}` })
      .where(({ docs }: Loose) => docs.id.eq(n)),
  "a delete": (db, n) => db.deleteFrom("docs").where(({ docs }: Loose) => docs.id.eq(n)),
  "a soft delete": (db, n) => db.softDelete("docs").where(({ docs }: Loose) => docs.id.eq(n)),
  "a merge": (db, n) =>
    db
      .mergeInto("docs")
      .using("notes", ({ docs, notes }: Loose) => notes.docId.eq(docs.id))
      .whenMatched()
      .update({ title: `t${n}` })
      .whenNotMatched()
      .insert(({ notes }: Loose) => ({ title: notes.body })),
}

describe.each(names)("statements that built-in plugins rewrite, on %s", (name) => {
  it.each(Object.entries(queries))("%s is what a new instance compiles", (_title, query) => {
    const { db } = make(name, all())
    for (let n = 1; n < 7; n++) {
      const context = { tenant: 100 + (n % 4) }
      const got = outcome(() => query(db.withContext(context), n).toSQL())
      expect(got).toEqual(
        outcome(() => query(make(name, all()).db.withContext(context), n).toSQL()),
      )
      if (typeof got !== "string") expect((got as CompiledQuery).params).toContain(context.tenant)
    }
  })

  it.each(["a select", "a left join", "an insert", "an update", "a delete"])(
    "%s is not printed a third time, and has the tenant of its call",
    (title) => {
      const { db, printers } = make(name, all())
      const run = (tenant: number): CompiledQuery =>
        queries[title]!(db.withContext({ tenant }), 1).toSQL()
      run(101)
      const { sql } = run(102)
      run(103)
      const before = printers()
      for (const tenant of [104, 105]) {
        const query = run(tenant)
        expect(query.sql).toBe(sql)
        expect(query.params).toContain(tenant)
        expect(query.params).not.toContain(tenant - 1)
      }
      expect(printers()).toBe(before)
    },
  )
})

describe("a kept statement of a tenant", () => {
  const read = (db: Loose): CompiledQuery => db.selectFrom("docs").select("title").toSQL()
  const warm = (db: Loose): void => {
    for (let i = 0; i < 3; i++) read(db.withContext({ tenant: 1 }))
  }

  it("is refused without a tenant, with the error of the first time", () => {
    const { db } = make("pg", [tenants()])
    const first = [undefined, { tenant: null }, { tenant: undefined }].map((context) =>
      outcome(() => read(make("pg", [tenants()]).db.withContext(context))),
    )
    expect(first[0]).toContain("tenantId() returned undefined")
    warm(db)
    for (let i = 0; i < 2; i++) {
      expect(
        [undefined, { tenant: null }, { tenant: undefined }].map((context) =>
          outcome(() => read(db.withContext(context))),
        ),
      ).toEqual(first)
    }
  })

  it("throws what the function of the tenant throws", () => {
    let signedIn = true
    const plugin = multiTenant({
      tables: ["docs"],
      column: "tenantId",
      tenantId: () => {
        if (!signedIn) throw new TypeError("signed out")
        return 1
      },
    })
    const { db } = make("pg", [plugin])
    for (let i = 0; i < 3; i++) read(db)
    signedIn = false
    expect(() => read(db)).toThrow("signed out")
    signedIn = true
    expect(read(db).params).toEqual([1])
  })

  it("is compiled again for a tenant of another kind", () => {
    const { db } = make("pg", [tenants()])
    warm(db)
    for (const tenant of ["1", 5_000_000_000, 7n, 1.5, true, Number.NaN, new Date(0), {}]) {
      const context = { tenant }
      expect(outcome(() => read(db.withContext(context)))).toEqual(
        outcome(() => read(make("pg", [tenants()]).db.withContext(context))),
      )
    }
  })

  it("asks for the tenant once for each statement", () => {
    let calls = 0
    const plugin = multiTenant({ tables: ["docs"], column: "tenantId", tenantId: () => ++calls })
    const { db } = make("pg", [plugin])
    for (let i = 1; i < 6; i++) expect(read(db).params).toEqual([i])
  })

  it("has the id of a plugin that was given one", () => {
    const plugin = (): SumakPlugin =>
      multiTenant({ tables: ["docs"], column: "tenantId", tenantId: 9 })
    const { db, printers } = make("pg", [plugin()])
    for (let i = 0; i < 3; i++) read(db)
    const before = printers()
    expect(read(db)).toEqual({
      sql: 'SELECT "title" FROM "docs" WHERE ("tenantId" = $1)',
      params: [9],
    })
    expect(printers()).toBe(before)
  })

  it("compares a tenant the statement writes itself, each time", () => {
    const { db } = make("pg", [tenants()])
    const insert = (tenant: number, tenantId: number): CompiledQuery =>
      db.withContext({ tenant }).insertInto("notes").values({ docId: 1, tenantId }).toSQL()
    for (let tenant = 1; tenant < 6; tenant++) {
      expect(insert(tenant, tenant).params).toEqual([1, tenant])
      expect(() => insert(tenant, tenant + 1)).toThrow("something other than the current tenant id")
    }
  })

  it("is refused in strict mode as often as it is built", () => {
    const { db } = make("pg", [tenants(true)])
    const crossed = (allowed: boolean): CompiledQuery => {
      const query = db
        .withContext({ tenant: 1 })
        .selectFrom("docs")
        .innerJoin("countries", ({ docs, countries }: Loose) => countries.code.eq(docs.title))
        .select(({ docs }: Loose) => ({ id: docs.id }))
      return (allowed ? query.crossTenant({ reason: "countries are shared" }) : query).toSQL()
    }
    for (let i = 0; i < 4; i++) {
      expect(crossed(true).params).toEqual([1])
      expect(() => crossed(false)).toThrow()
    }
  })

  it("does not cross to an instance with other plugins, in either direction", () => {
    const { db } = make("pg", [])
    const scoped = db.use(tenants())
    const elsewhere = scoped.withSchema("other")
    const both = db.use(tenants(), softDelete({ tables: ["docs"], column: "deletedAt" }))
    for (let i = 1; i < 5; i++) {
      const context = { tenant: i }
      expect(read(db).sql).toBe('SELECT "title" FROM "docs"')
      expect(read(scoped.withContext(context))).toEqual({
        sql: 'SELECT "title" FROM "docs" WHERE ("tenantId" = $1)',
        params: [i],
      })
      expect(read(elsewhere.withContext(context))).toEqual({
        sql: 'SELECT "title" FROM "other"."docs" WHERE ("tenantId" = $1)',
        params: [i],
      })
      const { sql, params } = read(both.withContext(context))
      expect(sql).toContain('"deletedAt" IS NULL')
      expect(params).toEqual([i])
    }
  })

  it("does not cross to a replica of an instance with other plugins", () => {
    const driver = () =>
      mockDriver("pg", { query: async () => [], execute: async () => ({ affected: 0 }) })
    const plain = sumak({ dialect: dialects.pg, schema, driver: driver() } as Loose)
    const db = withReplicas(plain, [driver()]) as Loose
    const scoped = db.use(tenants())
    for (let i = 1; i < 5; i++) {
      expect(read(db.replica).params).toEqual([])
      expect(read(scoped.withContext({ tenant: i }).replica).params).toEqual([i])
      expect(read(db.replica).sql).not.toContain("tenantId")
    }
  })

  it("lets a hook that is registered later see every statement", () => {
    const { db } = make("pg", [tenants()])
    warm(db)
    let seen = 0
    db.hook("select:before", () => {
      seen++
    })
    read(db.withContext({ tenant: 2 }))
    read(db.withContext({ tenant: 3 }))
    expect(seen).toBe(2)
  })

  it("follows an async context through calls that overlap", async () => {
    const request = new AsyncLocalStorage<number>()
    const { db } = make("pg", [
      multiTenant({
        tables: ["docs"],
        column: "tenantId",
        tenantId: () => request.getStore(),
      }),
    ])
    const seen = await Promise.all(
      Array.from({ length: 8 }, (_, tenant) =>
        request.run(tenant, async () => {
          const params: unknown[] = []
          for (let i = 0; i < 4; i++) {
            await Promise.resolve()
            params.push(...read(db).params)
          }
          return params
        }),
      ),
    )
    expect(seen).toEqual(Array.from({ length: 8 }, (_, tenant) => Array(4).fill(tenant)))
    expect(() => read(db)).toThrow("tenantId() returned undefined")
  })

  it("does not take a value of the statement for the tenant, however equal they are", () => {
    const { db } = make("pg", [tenants()])
    const query = (tenant: number, id: number): CompiledQuery =>
      db
        .withContext({ tenant })
        .selectFrom("docs")
        .select("id")
        .where(({ docs }: Loose) => docs.id.eq(id).and(docs.tenantId.eq(id)))
        .toSQL()
    for (let i = 0; i < 3; i++) expect(query(5, 5).params).toEqual([5, 5, 5])
    expect(query(6, 5).params).toEqual([5, 5, 6])
    expect(query(5, 6).params).toEqual([6, 6, 5])
  })

  it("is one for each order of the plugins", () => {
    const deleted = softDelete({ tables: ["docs"], column: "deletedAt" })
    const orders = [
      [tenants(), deleted],
      [deleted, tenants()],
    ].map((plugins) => make("pg", plugins).db)
    for (let tenant = 1; tenant < 5; tenant++) {
      const texts = orders.map((db) => read(db.withContext({ tenant })))
      expect(texts).toEqual([
        {
          sql: 'SELECT "title" FROM "docs" WHERE (("tenantId" = $1) AND ("deletedAt" IS NULL))',
          params: [tenant],
        },
        {
          sql: 'SELECT "title" FROM "docs" WHERE (("deletedAt" IS NULL) AND ("tenantId" = $1))',
          params: [tenant],
        },
      ])
    }
  })

  it("is refused for a view over its table every time, unless the view is named", () => {
    const withView = schema.views(({ db }) => ({ titles: db.selectFrom("docs").select("title") }))
    const titles = (unscopedViews: string[]): (() => CompiledQuery) => {
      const plugin = multiTenant({
        tables: ["docs"],
        column: "tenantId",
        tenantId: 1,
        unscopedViews,
      })
      const db = sumak({
        dialect: dialects.pg,
        schema: withView,
        plugins: [plugin],
      } as Loose) as Loose
      return () => db.selectFrom("titles").select("title").toSQL()
    }
    const [refused, accepted] = [titles([]), titles(["titles"])]
    for (let i = 0; i < 4; i++) {
      expect(refused).toThrow("it is a view over a table this plugin scopes")
      expect(accepted().sql).toBe('SELECT "title" FROM "titles"')
    }
  })

  it("does not let a plugin's filter count for a WHERE, however often it is asked", () => {
    const { db } = make("pg", [tenants()])
    const scoped = db.withContext({ tenant: 1 })
    for (let i = 0; i < 4; i++) {
      expect(scoped.deleteFrom("docs").allRows().toSQL().params).toEqual([1])
      expect(() => scoped.deleteFrom("docs").toSQL()).toThrow("allRows()")
    }
  })

  it("is not mixed up with a compiled query, which reads the tenant of its call too", async () => {
    const sent: unknown[][] = []
    const driver = mockDriver("pg", {
      connection: "single" as const,
      query: async (_sql: string, params: readonly unknown[]) => {
        sent.push([...params])
        return []
      },
      execute: async () => ({ affected: 0 }),
    })
    let tenant = 1
    const plugin = multiTenant({ tables: ["docs"], column: "tenantId", tenantId: () => tenant })
    const db = sumak({ dialect: dialects.pg, schema, driver, plugins: [plugin] } as Loose) as Loose
    for (let i = 0; i < 3; i++) read(db)
    const compiled = db.selectFrom("docs").select("title").toCompiled()
    for (tenant = 2; tenant < 5; tenant++) {
      sent.length = 0
      expect(compiled({}).params).toEqual([tenant])
      await db.prepared(compiled).many({})
      await db.selectFrom("docs").select("title").many()
      await db.transaction((trx: Loose) => trx.selectFrom("docs").select("title").many())
      expect(sent).toEqual([[tenant], [tenant], [tenant]])
    }
  })

  it("does not hold the context of a call", () => {
    const { db } = make("pg", [tenants()])
    let reads = 0
    const context = (tenant: number) => ({
      get tenant() {
        reads++
        return tenant
      },
    })
    for (let i = 0; i < 3; i++) read(db.withContext(context(i + 1)))
    reads = 0
    expect(read(db.withContext({ tenant: 9 })).params).toEqual([9])
    expect(reads).toBe(0)
  })
})

describe("a plugin whose rewriting is not declared structural", () => {
  const node: ASTNode = { type: "literal", value: 1 }

  it("is every plugin that is not one of the built-in ones, or changes one", () => {
    const declared = tenants()
    expect(isStructural(declared)).toBe(true)
    expect(isStructural(softDelete({ tables: ["docs"] }))).toBe(true)
    expect(isStructural(queryLimit())).toBe(true)
    expect(isStructural(withSchema("a"))).toBe(true)
    expect(isStructural(audit({ tables: ["docs"] }))).toBe(true)
    expect(isStructural(audit({ tables: ["docs"], userId: () => 1 }))).toBe(false)

    const same = (given: ASTNode): ASTNode => given
    expect(isStructural({ name: "mine", transformNode: same })).toBe(false)
    expect(isStructural({ ...declared, transformNode: same })).toBe(false)
    expect(isStructural(Object.create(declared) as SumakPlugin)).toBe(false)
    const patched = tenants()
    patched.transformNode = same
    expect(isStructural(patched)).toBe(false)
    class Mine extends MultiTenantPlugin {
      override transformNode(given: ASTNode): ASTNode {
        return given
      }
    }
    expect(isStructural(new Mine({ tables: ["docs"], tenantId: 1 }))).toBe(false)
  })

  it("keeps every statement of its instance compiled in full", () => {
    const mine: SumakPlugin = { name: "mine", transformNode: (given) => given }
    expect(new PluginManager([tenants()]).structural).toBe(true)
    expect(new PluginManager([tenants(), mine]).structural).toBe(false)
    expect(new PluginManager([{ name: "rows", transformResult: (rows) => rows }]).structural).toBe(
      true,
    )
    expect(new PluginManager([mine]).transformNode(node)).toBe(node)

    const { db, printers } = make("pg", [tenants(), mine])
    for (let i = 1; i < 5; i++) {
      const before = printers()
      db.withContext({ tenant: i }).selectFrom("docs").select("id").toSQL()
      expect(printers()).toBe(before + 1)
    }
  })

  it("asks for the user of an audit at every call", () => {
    const { db } = make("pg", [
      audit({
        tables: ["docs"],
        createdAt: "createdAt",
        updatedAt: "updatedAt",
        createdBy: "tenantId",
        updatedBy: "tenantId",
        userId: (context: { user?: number }) => context.user,
      }),
    ])
    const update = (user?: number): CompiledQuery =>
      db.withContext({ user }).update("docs").set({ title: "a" }).allRows().toSQL()
    for (const user of [1, undefined, 2, undefined, 3]) {
      expect(update(user).params).toEqual(user === undefined ? ["a"] : ["a", user])
    }
  })
})
