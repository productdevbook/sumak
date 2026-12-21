import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, expectTypeOf, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import type { AbilityLike } from "../../src/casl/where.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver, QueryEvent } from "../../src/driver/types.ts"
import { RowScopeError } from "../../src/errors.ts"
import { jsonArrayFrom } from "../../src/index.ts"
import { audit, caslAuthz, defaults, multiTenant } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SumakConfig } from "../../src/sumak.ts"
import { recordingDriver } from "../driver/recording-driver.ts"
import { mockDriver } from "../helpers/driver.ts"
import { rejection } from "../helpers/errors.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      tenant_id: integer().notNull().defaultTo(0),
      created_at: timestamp(),
      updated_at: timestamp(),
      created_by: text(),
      updated_by: text(),
      source: text(),
    },
    orders: {
      id: serial().primaryKey(),
      user_id: integer(),
      tenant_id: integer().notNull().defaultTo(0),
    },
  },
})

type Config = SumakConfig<typeof schema, "pg">
const open = (config: Partial<Config> = {}) => sumak({ dialect: pgDialect(), schema, ...config })

const byTenant = () => multiTenant({ tables: ["users", "orders"], tenantId: (ctx) => ctx.tenantId })

/** Answers every query with its own parameters, after a wait that reorders the requests. */
function echo(sent: (readonly unknown[])[] = []): Driver {
  return mockDriver("pg", {
    connection: "single" as const,
    async query(_sql: string, params: readonly unknown[]) {
      sent.push(params)
      await new Promise((resolve) => setTimeout(resolve, 5 - (Number(params.at(-1)) % 5)))
      return [{ id: params.at(-1) }]
    },
    async execute(_sql: string, params: readonly unknown[]) {
      sent.push(params)
      return { affected: 1 }
    },
  })
}

describe("db.withContext() and the plugins", () => {
  it("tenantId receives the context, in every position a table is filtered", () => {
    const query = open({ plugins: [byTenant()] })
      .withContext({ tenantId: 7 })
      .selectFrom("users")
      .leftJoin("orders", ({ users, orders }) => orders.user_id.eq(users.id))
      .select(({ users }) => ({ id: users.id }))
      .toSQL()
    expect(query.params).toEqual([7, 7])
  })

  it("two contexts at the same time never mix", async () => {
    const db = open({ plugins: [byTenant()], driver: echo() })
    const compiled = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq(placeholder("name")))
      .toCompiled<{ name: string }>()
    const request = async (tenantId: number) => {
      const mine = db.withContext({ tenantId })
      const own = mine.prepared(compiled)
      const seen: unknown[] = []
      for (let i = 0; i < 3; i++) {
        seen.push((await mine.selectFrom("users").select("id").many())[0]!.id)
        seen.push((await own.many({ name: "a" }))[0]!.id)
        await mine.transaction(async (trx) => {
          seen.push((await trx.selectFrom("orders").select("id").many())[0]!.id)
        })
      }
      return new Set(seen)
    }
    const ids = [1, 2, 3, 4, 5]
    expect(await Promise.all(ids.map(request))).toEqual(ids.map((id) => new Set([id])))
  })

  it("a compiled query keeps the context of the instance that compiled it", () => {
    const db = open({ plugins: [byTenant()] })
    const compile = (tenantId: number) =>
      db.withContext({ tenantId }).selectFrom("users").select("id").toCompiled()
    const [one, two] = [compile(1), compile(2)]
    expect([one({}).params, two({}).params, one({}).params]).toEqual([[1], [2], [1]])
    expect(one.sql).toBe(two.sql)
  })

  it("leaves the instance it was made from without one", () => {
    const db = open({ plugins: [multiTenant({ tables: ["users"], tenantId: (c) => c?.tenantId })] })
    db.withContext({ tenantId: 1 })
    expect(() => db.selectFrom("users").select("id").toSQL()).toThrow(RowScopeError)
  })

  it("ability receives it", () => {
    const ability = (owner: number): AbilityLike => {
      const { can, build } = new AbilityBuilder(createMongoAbility)
      can("read", "User", { id: owner })
      return build() as AbilityLike
    }
    const db = open({
      plugins: [caslAuthz({ ability: (ctx) => ctx.ability, subjects: { users: "User" } })],
    })
    const [one, two] = [1, 2].map((id) => db.withContext({ ability: ability(id) }))
    const compiled = one!.selectFrom("users").select("id").toCompiled()
    expect(one!.selectFrom("users").select("id").toSQL().params).toEqual([1])
    expect(two!.selectFrom("users").select("id").toSQL().params).toEqual([2])
    expect(compiled({}).params).toEqual([1])
  })

  it("audit's userId and defaults receive it, at every call of a compiled query", () => {
    const db = open({
      plugins: [
        audit({ tables: ["users"], userId: (ctx) => ctx.user }),
        defaults({ users: { source: (ctx) => ctx.source } }),
      ],
    })
    const ctx = { user: "ada", source: "web" }
    const mine = db.withContext(ctx)
    expect(mine.insertInto("users").values({ name: "x" }).toSQL().params).toEqual([
      "x",
      "ada",
      "ada",
      "web",
    ])
    expect(mine.update("users").set({ name: "y" }).allRows().toSQL().params).toEqual(["y", "ada"])

    const insert = mine
      .insertInto("users")
      .values({ name: placeholder("name") as never })
      .toCompiled<{ name: string }>()
    expect(insert({ name: "x" }).params).toEqual(["x", "ada", "ada", "web"])
    ctx.user = "bob"
    expect(insert({ name: "z" }).params).toEqual(["z", "bob", "bob", "web"])
  })

  it("a plugin of your own gets it in transformNode, transformTree and transformResult", async () => {
    const seen: unknown[] = []
    const own: SumakPlugin = {
      name: "own",
      transformNode(node, context) {
        seen.push(context)
        return node
      },
      transformTree(node, context) {
        seen.push(context)
        return node
      },
      transformResult(rows, ctx) {
        seen.push(ctx?.context)
        return rows
      },
    }
    const context = { id: 1 }
    const db = open({ plugins: [own], driver: recordingDriver("single") })
    await db.withContext(context).selectFrom("users").select("id").many()
    expect(seen).toEqual([context, context, context])
    await db.selectFrom("users").select("id").many()
    expect(seen.slice(3)).toEqual([undefined, undefined, undefined])
  })
})

describe("db.withContext() and nested rows", () => {
  const nested = (db: ReturnType<typeof open>) =>
    db.selectFrom("users").select(({ users }) => ({
      id: users.id,
      orders: jsonArrayFrom(
        db
          .selectFrom("orders")
          .select("id")
          .where(({ orders }) => orders.user_id.eq(users.id)),
      ),
    }))

  it("tenantId filters the nested query by it", () => {
    const db = open({ plugins: [byTenant()] }).withContext({ tenantId: 7 })
    expect(nested(db).toSQL().params).toEqual([7, 7])
  })

  it("transformResult gets it for the nested rows and for the outer ones", async () => {
    const seen: [number, unknown][] = []
    const own: SumakPlugin = {
      name: "own",
      perRow: true,
      transformResult(rows, ctx) {
        seen.push([Number(rows[0]!.id), ctx?.context])
        return rows
      },
    }
    const driver = mockDriver("pg", {
      query: async () => [{ id: 1, orders: [{ id: 2 }] }],
      execute: async () => ({ affected: 0 }),
    })
    const context = { requestId: "r1" }
    const db = open({ plugins: [own], driver })
    await nested(db.withContext(context)).many()
    expect(seen).toEqual([
      [2, context],
      [1, context],
    ])
    await nested(db).many()
    expect(seen.slice(2)).toEqual([
      [2, undefined],
      [1, undefined],
    ])
  })
})

describe("what keeps and carries the context", () => {
  it("use(), withSchema(), transactions, savepoints and pinned instances keep it", async () => {
    const context = { tenantId: 9 }
    const sent: (readonly unknown[])[] = []
    const db = open({ plugins: [byTenant()], driver: echo(sent) }).withContext(context)
    const check = (on: ReturnType<typeof open>) => {
      expect(on.selectFrom("users").select("id").toSQL().params).toEqual([9])
    }
    check(db.use({ name: "other" }))
    check(db.withSchema("app"))
    await db.connection(async (conn) => check(conn))
    await db.transaction(async (trx) => {
      check(trx)
      await trx.transaction(async (sp) => check(sp))
    })
    const controlled = await db.startTransaction()
    check(controlled)
    await controlled.rollback()
  })

  it("inside a transaction it gives an instance of the same transaction", async () => {
    const driver = recordingDriver("single")
    const db = open({ plugins: [byTenant()], driver })
    const log: string[] = []
    await db.transaction(async (trx) => {
      const mine = trx.withContext({ tenantId: 3 })
      expectTypeOf(mine).toEqualTypeOf<typeof trx>()
      mine.afterCommit(() => log.push("committed"))
      await mine.selectFrom("users").select("id").many()
    })
    expect(driver.sql[0]).toBe("BEGIN")
    expect(driver.sql).toHaveLength(3)
    expect(log).toEqual(["committed"])
  })

  it("hooks receive it, and none without a context", async () => {
    const seen: [string, unknown][] = []
    const db = open({ driver: recordingDriver("single") })
    db.hook("select:before", (ctx) => void seen.push(["select:before", ctx.context]))
    db.hook("query:before", (ctx) => void seen.push(["query:before", ctx.context]))
    db.hook("query:after", (ctx) => void seen.push(["query:after", ctx.context]))
    db.hook("result:transform", (rows, ctx) => {
      seen.push(["result:transform", ctx?.context])
      return rows
    })
    const names = ["select:before", "query:before", "query:after", "result:transform"]
    const context = { requestId: "r1" }
    await db.withContext(context).selectFrom("users").select("id").many()
    expect(seen).toEqual(names.map((name) => [name, context]))
    expect(seen[0]![1]).toBe(context)
    await db.selectFrom("users").select("id").many()
    expect(seen.slice(4)).toEqual(names.map((name) => [name, undefined]))
  })

  it("every event carries the same object", async () => {
    const events: QueryEvent[] = []
    const context = { requestId: "r1" }
    const db = open({
      driver: recordingDriver("single"),
      onQuery: (event) => events.push(event),
    })
    const mine = db.withContext(context)
    await mine.selectFrom("users").select("id").many()
    await mine.transaction(async (trx) => {
      trx.afterCommit(() => Promise.reject(new Error("late")))
      await trx.insertInto("users").values({ name: "a" }).exec()
    })
    await rejection(mine.transaction(() => Promise.reject(new Error("no"))))
    expect(events.map((event) => event.txPhase ?? event.phase)).toEqual([
      "start",
      "end",
      "begin",
      "start",
      "end",
      "commit",
      "after-commit",
      "begin",
      "rollback",
    ])
    for (const event of events) expect(event.context).toBe(context)

    events.length = 0
    await db.selectFrom("users").select("id").many()
    for (const event of events) expect(event.context).toBeUndefined()
  })
})
