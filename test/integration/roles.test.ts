import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { createFunction } from "../../src/builder/ddl/function.ts"
import { createPolicy } from "../../src/builder/ddl/policy.ts"
import { createTrigger } from "../../src/builder/ddl/trigger.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { generateSchemaCode, introspectPg } from "../../src/introspect/index.ts"
import { DestructiveMigrationError, diffSchemas } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import {
  applyMigration,
  MigrationStepError,
  planMigration,
  runPlan,
} from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import * as schemaFactories from "../../src/schema/index.ts"
import { grant, role } from "../../src/schema/role.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

type Grants = ReturnType<ReturnType<typeof grant>["to"]>[]

const roles = {
  app_user: role({ login: false }),
  report_reader: role({ login: true, connectionLimit: 5 }),
}

const make = (grants: Grants, declared: Record<string, ReturnType<typeof role>> = roles) =>
  defineSchema({
    casing: "snake_case",
    roles: declared,
    grants,
    tables: {
      orders: {
        id: serial().primaryKey(),
        orderTotal: integer(),
        customerName: text().name("customer"),
      },
    },
  })
    .rls({ orders: "enable" })
    .policies(({ createPolicy }) => [
      createPolicy("everyone")
        .on("orders")
        .to(...(Object.keys(declared) as never[]))
        .using(sql`true`)
        .build(),
    ])

const connect = (schema = make([])) =>
  sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })

const both = [
  grant(["SELECT", "INSERT"], "orders").to("app_user"),
  grant("SELECT", "orders").to("report_reader"),
]

const apply = async (schema: ReturnType<typeof make>, options = {}) => {
  const db = connect(schema)
  const live = await readLiveSchema(db, schema)
  await applyMigration(db, live.before, schema, options)
}

const can = async (role: string, privilege: string): Promise<boolean> =>
  (
    (await pg.query("SELECT has_table_privilege($1, 'orders', $2) AS ok", [role, privilege])) as {
      rows: { ok: boolean }[]
    }
  ).rows[0]!.ok

const asRole = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
  await pg.exec(`SET ROLE "${name}"`)
  try {
    return await run()
  } finally {
    await pg.exec("RESET ROLE")
  }
}

const roleRows = async () =>
  (
    (await pg.query(
      "SELECT rolname, rolcanlogin, rolconnlimit FROM pg_roles WHERE rolname IN ('app_user', 'report_reader') ORDER BY 1",
    )) as { rows: { rolname: string; rolcanlogin: boolean; rolconnlimit: number }[] }
  ).rows

const scratch = async (): Promise<number> =>
  (await pg.query("SELECT 1 FROM pg_namespace WHERE nspname LIKE 'sumak_scratch%'")).rows.length

describe("roles and grants on PostgreSQL", () => {
  it("creates the roles, the table, the grants and the policy, and the grants take effect", async () => {
    await apply(make(both))
    expect(await roleRows()).toEqual([
      { rolname: "app_user", rolcanlogin: false, rolconnlimit: -1 },
      { rolname: "report_reader", rolcanlogin: true, rolconnlimit: 5 },
    ])
    expect(await can("app_user", "SELECT")).toBe(true)
    expect(await can("app_user", "INSERT")).toBe(true)
    expect(await can("app_user", "DELETE")).toBe(false)
    expect(await can("report_reader", "SELECT")).toBe(true)
    expect(await can("report_reader", "INSERT")).toBe(false)

    await asRole("app_user", async () => {
      await pg.query("INSERT INTO orders (id, customer) VALUES (1, 'x')")
      expect((await pg.query("SELECT customer FROM orders")).rows).toEqual([{ customer: "x" }])
      await expect(pg.query("DELETE FROM orders")).rejects.toThrow(
        "permission denied for table orders",
      )
    })
    await asRole("report_reader", async () => {
      expect((await pg.query("SELECT customer FROM orders")).rows).toHaveLength(1)
      await expect(pg.query("INSERT INTO orders (id) VALUES (2)")).rejects.toThrow(
        "permission denied for table orders",
      )
    })
  })

  it("a live read of what was applied plans no step", async () => {
    const schema = make(both)
    await apply(schema)
    const db = connect(schema)
    const live = await readLiveSchema(db, schema)
    expect(planMigration(db, live.before, schema).steps).toEqual([])
    expect(diffSchemas(live.before, schema)).toEqual([])
    expect(live.removals).toEqual([])
    expect(await scratch()).toBe(0)
  })

  it("reading does not create the roles", async () => {
    const schema = make(both)
    const db = connect(schema)
    const live = await readLiveSchema(db, schema)
    const plan = planMigration(db, live.before, schema)
    expect(plan.steps.map((s) => s.sql).slice(0, 2)).toEqual([
      'CREATE ROLE "app_user" WITH NOLOGIN',
      'CREATE ROLE "report_reader" WITH LOGIN CONNECTION LIMIT 5',
    ])
    expect(await roleRows()).toEqual([])
    expect(await scratch()).toBe(0)
  })

  it("a role that exists without any table is not created again", async () => {
    await pg.exec(
      'CREATE ROLE "app_user" WITH NOLOGIN; CREATE ROLE "report_reader" WITH LOGIN CONNECTION LIMIT 5',
    )
    const schema = make(both)
    const db = connect(schema)
    const live = await readLiveSchema(db, schema)
    const steps = planMigration(db, live.before, schema).steps.map((s) => s.sql)
    expect(steps.filter((s) => s.startsWith("CREATE ROLE"))).toEqual([])
    expect(steps[0]).toMatch(/^CREATE TABLE "orders"/)
  })

  it("removing a grant revokes it, without allowDestructive", async () => {
    await apply(make(both))
    const next = make([grant("SELECT", "orders").to("app_user"), both[1]!])
    const db = connect(next)
    const live = await readLiveSchema(db, next)
    const plan = planMigration(db, live.before, next)
    expect(plan.steps.map((s) => s.sql)).toEqual([
      'REVOKE INSERT ON TABLE "orders" FROM "app_user"',
    ])
    expect(plan.hasDestructiveSteps).toBe(false)
    expect(live.removals).toEqual([])
    await applyMigration(db, live.before, next)
    expect(await can("app_user", "INSERT")).toBe(false)
    expect(await can("app_user", "SELECT")).toBe(true)
    await asRole("app_user", async () => {
      await expect(pg.query("INSERT INTO orders (id) VALUES (3)")).rejects.toThrow(
        "permission denied for table orders",
      )
    })
  })

  it("a changed attribute is ALTER ROLE", async () => {
    await apply(make(both))
    const next = make(both, { ...roles, report_reader: role({ login: true, connectionLimit: 9 }) })
    const db = connect(next)
    const live = await readLiveSchema(db, next)
    const plan = planMigration(db, live.before, next)
    expect(plan.steps.map((s) => s.sql)).toEqual([
      'ALTER ROLE "report_reader" WITH CONNECTION LIMIT 9',
    ])
    await applyMigration(db, live.before, next)
    expect((await roleRows())[1]!.rolconnlimit).toBe(9)
    expect(planMigration(db, (await readLiveSchema(db, next)).before, next).steps).toEqual([])
  })

  it("ALL reads back as ALL", async () => {
    const schema = make([grant("ALL", "orders").to("app_user")])
    await apply(schema)
    expect(await can("app_user", "TRUNCATE")).toBe(true)
    const db = connect(schema)
    expect(planMigration(db, (await readLiveSchema(db, schema)).before, schema).steps).toEqual([])
  })

  it("a role the schema does not list is not read, and never dropped from a live database", async () => {
    await apply(make(both))
    await pg.exec('CREATE ROLE "stranger"; GRANT SELECT ON orders TO "stranger"')
    for (const declared of [{ app_user: roles.app_user }, {}]) {
      const next = make([], declared as never)
      const db = connect(next)
      const live = await readLiveSchema(db, next)
      const steps = planMigration(db, live.before, next).steps.map((s) => s.sql)
      expect(steps.some((s) => s.includes("stranger"))).toBe(false)
      expect(steps.some((s) => s.startsWith("DROP ROLE"))).toBe(false)
      expect(live.removals.some((r) => r.includes("report_reader"))).toBe(false)
    }
    expect(await can("stranger", "SELECT")).toBe(true)
  })

  it("a role removed between two schemas is dropped after its grants, with allowDestructive", async () => {
    const before = make(both)
    await apply(before)
    const after = make([grant("SELECT", "orders").to("app_user")], { app_user: roles.app_user })
    const db = connect(after)
    expect(() => planMigration(db, before, after)).toThrow(DestructiveMigrationError)
    const plan = planMigration(db, before, after, { allowDestructive: true })
    expect(plan.steps.map((s) => s.sql).filter((s) => /ROLE|REVOKE/.test(s))).toEqual([
      'REVOKE INSERT ON TABLE "orders" FROM "app_user"',
      'REVOKE SELECT ON TABLE "orders" FROM "report_reader"',
      'DROP ROLE IF EXISTS "report_reader"',
    ])
    await applyMigration(db, before, after, { allowDestructive: true })
    expect((await roleRows()).map((r) => r.rolname)).toEqual(["app_user"])
  })

  it("DROP ROLE of a role that owns an object is the database's refusal", async () => {
    const before = make(both)
    await apply(before)
    await pg.exec('ALTER TABLE orders OWNER TO "report_reader"')
    const after = make([grant("SELECT", "orders").to("app_user")], { app_user: roles.app_user })
    const db = connect(after)
    await expect(applyMigration(db, before, after, { allowDestructive: true })).rejects.toThrow(
      MigrationStepError,
    )
    expect((await roleRows()).map((r) => r.rolname)).toContain("report_reader")
  })

  it("introspect reads the roles it is given and the grants on the tables", async () => {
    await apply(make(both))
    const read = await introspectPg(pgliteDriver(pg), { roles: ["app_user", "report_reader"] })
    expect(read.roles?.map((r) => r.name)).toEqual(["app_user", "report_reader"])
    expect(read.grants).toEqual([
      { table: "orders", role: "app_user", privileges: ["SELECT", "INSERT"] },
      { table: "orders", role: "report_reader", privileges: ["SELECT"] },
    ])
    const code = generateSchemaCode(read)
    expect(code).toContain("app_user: role()")
    expect(code).toContain("report_reader: role({ login: true, connectionLimit: 5 })")
    expect(code).toContain('grant(["SELECT","INSERT"], "orders").to("app_user")')
    expect(code).toContain('.to("app_user", "report_reader")')

    expect((await introspectPg(pgliteDriver(pg))).roles).toBeUndefined()
    await expect(introspectPg(pgliteDriver(pg), { roles: ["nobody"] })).rejects.toThrow(
      'role "nobody" does not exist',
    )
  })
})

describe("a policy, a trigger and a grant on a table of a namespace", () => {
  const key = "rns.invoiceRows"
  const build = (word: string) =>
    defineSchema({
      casing: "snake_case",
      schemas: ["rns"],
      roles: { app_user: role() },
      grants: [grant("SELECT", key).to("app_user")],
      tables: { [key]: { rowId: integer().primaryKey(), cardNo: text() } },
    })
      .functions(() => ({
        stampCard: createFunction("rns_stamp")
          .returns("trigger")
          .languagePlpgsql()
          .rawBody("BEGIN NEW.card_no := upper(NEW.card_no); RETURN NEW; END")
          .build(),
      }))
      .triggers(({ createTrigger }) => [
        createTrigger("rns_trg")
          .on(key)
          .before("INSERT")
          .forEachRow()
          .executeFunction("stampCard")
          .build(),
      ])
      .rls({ [key]: "enable" })
      .policies(({ createPolicy }) => [
        createPolicy("own")
          .on(key)
          .to("app_user")
          .using(sql.unsafe(`card_no = '${word}'`))
          .build(),
      ])

  it("is created, compared, changed and dropped by its key", async () => {
    const first = build("A")
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: first })
    const plan = async (schema: typeof first) =>
      planMigration(db, (await readLiveSchema(db, schema)).before, schema, {
        allowDestructive: true,
      })
    await runPlan(db, await plan(first))
    expect((await plan(first)).steps).toEqual([])

    await db
      .insertInto(key)
      .values([
        { rowId: 1, cardNo: "a" },
        { rowId: 2, cardNo: "b" },
      ])
      .exec()
    const asApp = async () => {
      await pg.exec("GRANT USAGE ON SCHEMA rns TO app_user; SET ROLE app_user")
      try {
        return await db.selectFrom(key).select("cardNo").many()
      } finally {
        await pg.exec("RESET ROLE; REVOKE USAGE ON SCHEMA rns FROM app_user")
      }
    }
    expect(await asApp()).toEqual([{ cardNo: "A" }])

    const second = build("B")
    expect((await plan(second)).steps.map((s) => s.sql)).toEqual([
      'ALTER POLICY "own" ON "rns"."invoiceRows" USING (card_no = \'B\')',
    ])
    await runPlan(db, await plan(second))
    expect(await asApp()).toEqual([{ cardNo: "B" }])

    const code = generateSchemaCode(
      await introspectPg(pgliteDriver(pg), { schema: ["public", "rns"] }),
    )
    expect(code.split('.on("rns.invoiceRows")')).toHaveLength(3)

    const empty = defineSchema({ tables: {} })
    await runPlan(db, planMigration(db, second, empty, { allowDestructive: true }))
    const { rows } = await pg.query("SELECT 1 FROM pg_namespace WHERE nspname = 'rns'")
    expect(rows).toEqual([])
  })
})

describe("objects of two namespaces with the same names", () => {
  const tableKeys = ["ns_a.itemRows", "ns_b.itemRows"] as const
  const fn = (schema?: string) => {
    const name = schema === undefined ? "base_stamp" : "stamp"
    const b = schema === undefined ? createFunction(name) : createFunction(name, schema)
    return b
      .returns("trigger")
      .languagePlpgsql()
      .rawBody("BEGIN NEW.card_no := upper(NEW.card_no); RETURN NEW; END")
      .build()
  }

  interface Options {
    usingA?: string
    forceB?: boolean
    policyB?: boolean
    triggerB?: boolean
  }

  const build = ({ usingA = "true", forceB = false, policyB = true, triggerB = true }: Options) => {
    const columns = { rowId: integer().primaryKey(), cardNo: text() }
    return defineSchema({
      casing: "snake_case",
      schemas: ["ns_a", "ns_b"],
      tables: { "ns_a.itemRows": columns, "ns_b.itemRows": columns },
    })
      .functions(() => ({
        stampA: fn("ns_a"),
        stampB: fn("ns_b"),
        baseStamp: fn(),
      }))
      .triggers(({ createTrigger }) => [
        createTrigger("stamp_trg")
          .on("ns_a.itemRows")
          .before("INSERT")
          .forEachRow()
          .executeFunction("stampA")
          .build(),
        ...(triggerB
          ? [
              createTrigger("stamp_trg")
                .on("ns_b.itemRows")
                .before("INSERT")
                .forEachRow()
                .executeFunction("baseStamp")
                .build(),
            ]
          : []),
      ])
      .rls({ "ns_a.itemRows": "force", "ns_b.itemRows": forceB ? "force" : "enable" })
      .policies(({ createPolicy }) => [
        createPolicy("own").on("ns_a.itemRows").using(sql.unsafe(usingA)).build(),
        ...(policyB
          ? [createPolicy("own").on("ns_b.itemRows").using(sql.unsafe("true")).build()]
          : []),
      ])
  }

  const session = () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: build({}) })
    const steps = async (schema: ReturnType<typeof build>) =>
      planMigration(db, (await readLiveSchema(db, schema)).before, schema, {
        allowDestructive: true,
      }).steps.map((s) => s.sql)
    const run = async (schema: ReturnType<typeof build>) =>
      runPlan(
        db,
        planMigration(db, (await readLiveSchema(db, schema)).before, schema, {
          allowDestructive: true,
        }),
      )
    return { steps, run }
  }

  const count = async (sqlText: string): Promise<number> => (await pg.query(sqlText)).rows.length

  it("keeps the two namespaces apart when one of them changes or loses an object", async () => {
    const { steps, run } = session()
    await run(build({}))
    expect(await steps(build({}))).toEqual([])
    expect(await count("SELECT 1 FROM pg_policies WHERE policyname = 'own'")).toBe(2)
    expect(await count("SELECT 1 FROM pg_trigger WHERE tgname = 'stamp_trg'")).toBe(2)

    expect(await steps(build({ usingA: "false" }))).toEqual([
      'ALTER POLICY "own" ON "ns_a"."itemRows" USING (false)',
    ])
    expect(await steps(build({ forceB: true }))).toEqual([
      'ALTER TABLE "ns_b"."itemRows" FORCE ROW LEVEL SECURITY',
    ])

    await run(build({ usingA: "false", forceB: true }))
    expect(await steps(build({ usingA: "false", forceB: true }))).toEqual([])

    const dropped = build({ usingA: "false", forceB: true, policyB: false, triggerB: false })
    expect(await steps(dropped)).toEqual([
      'DROP POLICY IF EXISTS "own" ON "ns_b"."itemRows"',
      'DROP TRIGGER IF EXISTS "stamp_trg" ON "ns_b"."itemRows"',
    ])
    await run(dropped)
    expect(await steps(dropped)).toEqual([])
    const left = await pg.query("SELECT schemaname FROM pg_policies WHERE policyname = 'own'")
    expect(left.rows).toEqual([{ schemaname: "ns_a" }])
    expect(
      await count("SELECT 1 FROM pg_trigger WHERE tgname = 'stamp_trg' AND NOT tgisinternal"),
    ).toBe(1)
  })

  it("introspect, generate and evaluate gives a schema that plans no step", async () => {
    const { steps, run } = session()
    await run(build({}))
    await pg.exec(
      "CREATE TYPE ns_a.kind AS ENUM ('x', 'y'); CREATE VIEW ns_a.card_view AS SELECT card_no FROM ns_a.\"itemRows\"",
    )
    const read = await introspectPg(pgliteDriver(pg), { schema: ["public", "ns_a", "ns_b"] })
    expect(read.policies?.map((p) => [p.schema, p.name])).toEqual([
      ["ns_a", "own"],
      ["ns_b", "own"],
    ])
    expect(read.rls).toEqual({ "ns_a.itemRows": "force", "ns_b.itemRows": "enable" })
    expect(read.enums).toEqual([{ name: "ns_a.kind", values: ["x", "y"] }])

    const code = generateSchemaCode(read)
    expect(code).toContain('.on("ns_a.itemRows")')
    expect(code).toContain('.on("ns_b.itemRows")')
    expect(code).toContain('namedEnum("ns_a.kind", ["x","y"])')
    expect(code).toContain('createFunction("stamp", "ns_b")')
    expect(code).toContain('// TODO: view "card_view" left out')
    const scope: Record<string, unknown> = {
      ...schemaFactories,
      sql,
      createFunction,
      createTrigger,
      createPolicy,
    }
    const schema = new Function(
      ...Object.keys(scope),
      code.replace(/^import .*\n/gm, "").replace(/^export const \w+ = /m, "return "),
    )(...Object.values(scope))
    expect(await steps(schema)).toEqual([])
  })
})
