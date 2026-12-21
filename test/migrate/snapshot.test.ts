import { describe, expect, it } from "vitest"

import { createFunction } from "../../src/builder/ddl/function.ts"
import { createPolicy } from "../../src/builder/ddl/policy.ts"
import { createTrigger } from "../../src/builder/ddl/trigger.ts"
import { compileDDL } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { InvalidConfigError, InvalidSchemaError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import type { DiffOptions } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { serializeSchema, stableJson } from "../../src/migrate/snapshot.ts"
import type { SchemaSnapshot } from "../../src/migrate/snapshot.ts"
import { column } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import {
  bigint,
  boolean,
  customType,
  integer,
  jsonb,
  serial,
  text,
  timestamp,
  timestamptz,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { AnySchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { grant, role } from "../../src/schema/role.ts"
import { sequence } from "../../src/schema/sequence.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const throughJson = (schema: AnySchema, dialect: Dialect): SchemaSnapshot =>
  JSON.parse(stableJson(serializeSchema(schema, dialect))) as SchemaSnapshot

function plan(
  before: AnySchema,
  after: AnySchema,
  dialect: Dialect = pgDialect(),
  options: DiffOptions = {},
): string[] {
  const db = sumak({ dialect, schema: after })
  return planMigration(db, throughJson(before, dialect), after, options).steps.map((s) => s.sql)
}

const mood = namedEnum("mood", ["sad", "ok", "happy"])

const portableTables = (partial: boolean) => ({
  users: defineTable(
    "users",
    {
      id: serial().primaryKey(),
      email: varchar(200).notNull().unique(),
      age: integer().check("age > 0"),
      nick: text().defaultTo("it's me"),
      score: integer().notNull().defaultTo(-5),
      active: boolean().notNull().defaultTo(true),
      kind: varchar(10).oneOf(["a", "b"]).defaultTo("a"),
      seenAt: timestamp().defaultTo(sql`CURRENT_TIMESTAMP`),
      token: varchar(40).$defaultFn(() => "x"),
    },
    {
      constraints: { checks: [{ name: "ck_score", expression: sql<boolean>`score > -10` }] },
      indexes: [
        { name: "ix_users_age", columns: [{ column: "age", direction: "desc" }] },
        ...(partial ? [{ name: "ix_users_adult", columns: ["age"], where: "age >= 18" }] : []),
      ],
    },
  ),
  memberships: defineTable(
    "memberships",
    {
      userId: integer().notNull().references("users", "id").onDelete("CASCADE"),
      team: varchar(20).notNull(),
      since: integer(),
    },
    {
      constraints: {
        primaryKey: ["userId", "team"],
        uniques: [{ name: "uq_team_since", columns: ["team", "since"] }],
      },
    },
  ),
})

const portable = (partial: boolean) =>
  defineSchema({ tables: portableTables(partial) })
    .views(({ db }) => ({
      adults: db
        .selectFrom("users")
        .select("id", "age")
        .where(({ users }) => users.age.gte(18)),
    }))
    .views(({ db }) => ({
      adult_ids: db.selectFrom("adults").select("id"),
    }))

const me = (returns = "text") =>
  createFunction("whoami")
    .returns(returns)
    .languageSql()
    .stable()
    .body(() => sql.unsafe("current_setting('app.user')"))
    .build()

const touch = createFunction("touch")
  .returns("trigger")
  .plpgsql((b) => {
    b.return(column("new"))
  })
  .buildNode()

const full = defineSchema({
  casing: "snake_case",
  enums: [mood],
  schemas: ["billing"],
  sequences: { invoice_no: sequence({ start: 1000 }) },
  roles: { app_user: role({ login: false }) },
  grants: [grant(["SELECT", "INSERT"], "people").to("app_user")],
  rls: { people: "enable" },
  functions: [me(), touch],
  triggers: [
    createTrigger("people_touch")
      .on("people")
      .before("UPDATE")
      .forEachRow()
      .executeFunction("touch")
      .build(),
  ],
  policies: [
    createPolicy("own")
      .on("people")
      .for("SELECT")
      .using(sql.unsafe<boolean>("owner = whoami()"))
      .build(),
  ],
  tables: {
    people: defineTable(
      "people",
      {
        id: bigint().generatedAlwaysAsIdentity({ startWith: 9007199254740993n }).primaryKey(),
        owner: text().notNull(),
        createdAt: timestamptz()
          .notNull()
          .defaultTo(sql`now()`),
        ownerKey: text().generatedAlwaysAs(sql`lower(owner)`, { stored: true }),
        feeling: mood.column().defaultTo("ok"),
        payload: jsonb().defaultTo({ a: [1, 2] }),
        tags: text().array(),
        room: integer(),
      },
      {
        comment: "who uses it",
        constraints: {
          excludes: [
            {
              name: "ex_room",
              method: "gist",
              elements: [
                { expr: "room", operator: "=" },
                { expr: sql`lower(owner)`, operator: "=" },
              ],
              where: "room IS NOT NULL",
            },
          ],
        },
        indexes: [
          { name: "ix_owner", columns: [{ expression: sql`lower(owner)` }], unique: true },
          { name: "ix_room", columns: ["room"], where: sql<boolean>`room > 0`, include: ["owner"] },
        ],
      },
    ),
    "billing.invoices": { id: serial().primaryKey(), person: bigint().references("people", "id") },
  },
}).views(({ db, materialized, fromSql }) => ({
  owners: materialized(db.selectFrom("people").select("owner", "createdAt"), { withData: false }),
  raw_owners: fromSql(sql`SELECT owner FROM people`),
}))

describe("schema, snapshot, parse, diff gives no step", () => {
  it.each<[string, Dialect, boolean]>([
    ["pg", pgDialect(), true],
    ["mysql", mysqlDialect(), false],
    ["mariadb", mysqlDialect({ flavor: "mariadb" }), false],
    ["sqlite", sqliteDialect(), true],
    ["mssql", mssqlDialect(), false],
  ])("on %s, with views and what indexes it has", (_name, dialect, partial) => {
    expect(plan(portable(partial), portable(partial), dialect)).toEqual([])
  })

  it("on pg with every kind of object", () => {
    expect(plan(full, full)).toEqual([])
  })

  it("a schema built the same way again is the same text", () => {
    const text = stableJson(serializeSchema(portable(true), pgDialect()))
    expect(stableJson(serializeSchema(portable(true), pgDialect()))).toBe(text)
    expect(text.endsWith("}\n")).toBe(true)
  })
})

describe("serializeSchema", () => {
  it("has sorted keys, printed SQL and no functions", () => {
    const schema = defineSchema({
      casing: "snake_case",
      tables: {
        users: {
          id: serial().primaryKey(),
          fullName: text().notNull().defaultTo("x"),
          token: text().$defaultFn(() => "t"),
        },
      },
    }).views(({ db }) => ({
      names: db
        .selectFrom("users")
        .select("fullName")
        .where(({ users }) => users.id.gt(3)),
    }))
    expect(stableJson(serializeSchema(schema, pgDialect()))).toBe(`{
  "enums": {},
  "functions": [],
  "grants": [],
  "policies": [],
  "rls": {},
  "roles": {},
  "schemas": [],
  "sequences": {},
  "tables": {
    "users": {
      "columns": [
        {
          "name": "id",
          "notNull": true,
          "primaryKey": true,
          "type": "serial"
        },
        {
          "default": "'x'",
          "name": "full_name",
          "notNull": true,
          "type": "text"
        },
        {
          "name": "token",
          "type": "text"
        }
      ]
    }
  },
  "triggers": [],
  "views": {
    "names": {
      "dependsOn": [
        "users"
      ],
      "materialized": false,
      "sql": "SELECT \\"full_name\\" AS \\"full_name\\" FROM \\"users\\" WHERE (\\"id\\" > 3)"
    }
  }
}
`)
  })

  it("keeps the type a custom type has on its dialect", () => {
    const point = customType({ dataType: { pg: "point", mysql: "geometry" } })
    const schema = defineSchema({ tables: { t: { at: point() } } })
    const [stored] = serializeSchema(schema, mysqlDialect()).tables.t!.columns
    expect(stored!.dialectType).toBe("geometry")
    expect(plan(schema, schema, mysqlDialect())).toEqual([])
  })

  it("refuses a bound value, which DDL cannot carry", () => {
    const schema = defineSchema({
      tables: { t: { n: integer().check(sql<boolean>`n > ${3}`) } },
    })
    expect(() => serializeSchema(schema, pgDialect())).toThrow(InvalidSchemaError)
    expect(() => serializeSchema(schema, pgDialect())).toThrow('column "t"."n" binds a value')
  })
})

describe("a snapshot as before", () => {
  const table = (columns: Record<string, any>) => defineSchema({ tables: { t: columns } })

  it("prints the change from the schema's own nodes", () => {
    const before = table({ id: integer(), note: text().defaultTo("a") })
    const after = table({ id: integer(), note: text().defaultTo("b"), extra: text() })
    const steps = plan(before, after).join("\n")
    expect(steps).toContain('ADD COLUMN "extra" text')
    expect(steps).toContain(`ALTER COLUMN "note" SET DEFAULT 'b'`)
  })

  it("keeps the name of a column check, and sees that an older snapshot has none", () => {
    const checked = (name?: string) =>
      table({ n: integer().check("n > 0", name === undefined ? {} : { name }) })
    const [stored] = serializeSchema(checked("ck_n"), pgDialect()).tables.t!.columns
    expect(stored).toMatchObject({ check: "n > 0", checkName: "ck_n" })
    expect(plan(checked("ck_n"), checked("ck_n"))).toEqual([])
    expect(plan(checked(), checked("ck_n"), pgDialect(), { allowDestructive: true })).toEqual([
      'ALTER TABLE "t" DROP CONSTRAINT "t_n_check"',
      'ALTER TABLE "t" ADD CONSTRAINT "ck_n" CHECK (n > 0)',
    ])
  })

  it("sees a change of a check and of an index predicate", () => {
    const make = (n: number) =>
      defineSchema({
        tables: {
          t: defineTable(
            "t",
            { a: integer() },
            {
              constraints: { checks: [{ name: "ck", expression: `a > ${n}` }] },
              indexes: [{ name: "ix", columns: ["a"], where: `a > ${n}` }],
            },
          ),
        },
      })
    const steps = plan(make(1), make(2), pgDialect(), { allowDestructive: true })
    expect(steps).toHaveLength(4)
    expect(steps).toContain('ALTER TABLE "t" DROP CONSTRAINT "ck"')
    expect(steps.filter((s) => s.includes("a > 2"))).toEqual([
      expect.stringMatching(/ADD CONSTRAINT "ck" CHECK/),
      expect.stringMatching(/^CREATE INDEX "ix"/),
    ])
  })

  it("does not call the same SQL from another AST a change", () => {
    const before = table({ n: integer().defaultTo(5), flag: boolean().defaultTo(true) })
    const after = table({
      n: integer().defaultTo(sql`5`),
      flag: boolean().defaultTo(sql`TRUE`),
    })
    expect(plan(before, after)).toEqual([])
  })

  it("drops and creates a changed view with the views that read it", () => {
    const make = (age: number) =>
      defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } })
        .views(({ db }) => ({
          adults: db
            .selectFrom("users")
            .select("id")
            .where(({ users }) => users.age.gte(age)),
        }))
        .views(({ db }) => ({ adult_ids: db.selectFrom("adults").select("id") }))
    expect(plan(make(18), make(21))).toEqual([
      'DROP VIEW IF EXISTS "adult_ids"',
      'DROP VIEW IF EXISTS "adults"',
      'CREATE VIEW "adults" AS SELECT "id" FROM "users" WHERE ("age" >= 21)',
      'CREATE VIEW "adult_ids" AS SELECT "id" FROM "adults"',
    ])
  })

  it("knows the view that only the text of another one names", () => {
    const make = (age: number) =>
      defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } })
        .views(({ db }) => ({
          adults: db
            .selectFrom("users")
            .select("id")
            .where(({ users }) => users.age.gte(age)),
        }))
        .views(({ fromSql }) => ({ adult_ids: fromSql(sql`SELECT id FROM adults`) }))
    expect(throughJson(make(18), pgDialect()).views["adult_ids"]!.dependsOn).toEqual(["adults"])
    expect(plan(make(18), make(21))).toEqual([
      'DROP VIEW IF EXISTS "adult_ids"',
      'DROP VIEW IF EXISTS "adults"',
      'CREATE VIEW "adults" AS SELECT "id" FROM "users" WHERE ("age" >= 21)',
      'CREATE VIEW "adult_ids" AS SELECT id FROM adults',
    ])
  })

  it("rebuilds a policy with the function it calls", () => {
    const make = (returns: string) =>
      defineSchema({
        tables: { t: { owner: text() } },
        functions: [me(returns)],
        rls: { t: "enable" },
        policies: [
          createPolicy("own")
            .on("t")
            .using({
              type: "function_call",
              name: "whoami",
              args: [],
            })
            .build(),
        ],
      })
    const steps = plan(make("text"), make("varchar"))
    expect(steps[0]).toBe('DROP POLICY IF EXISTS "own" ON "t"')
    expect(steps[1]).toBe('DROP FUNCTION IF EXISTS "whoami"()')
    expect(steps.at(-1)).toBe('CREATE POLICY "own" ON "t" USING (whoami())')
  })

  it("is refused without the dialect value it was made with", () => {
    const schema = table({ id: integer() })
    const stored = throughJson(schema, pgDialect())
    expect(() => diffSchemas(stored, schema)).toThrow(InvalidConfigError)
    expect(() => diffSchemas(stored, schema, { dialect: "pg" })).toThrow(InvalidConfigError)
    expect(diffSchemas(stored, schema, { dialect: pgDialect() })).toEqual([])
  })

  it("prints a changed MySQL column with its whole definition", () => {
    const before = table({ a: varchar(10).defaultTo("x") })
    const after = table({ a: varchar(20).defaultTo("x") })
    const db = sumak({ dialect: mysqlDialect(), schema: after })
    const nodes = diffSchemas(throughJson(before, mysqlDialect()), after, {
      dialect: mysqlDialect(),
    })
    expect(nodes.map((n) => compileDDL(db, n).sql)).toEqual([
      "ALTER TABLE `t` MODIFY COLUMN `a` varchar(20) DEFAULT 'x'",
    ])
  })
})
