import { exists } from "../../src/query/expression.ts"
import { integer, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = any
type Scope = Record<string, any>
export type Row = Record<string, unknown>
type Seed = Record<string, [Row, ...Row[]]>

const KEYS = { users: "id", orders: "id", twins: "id", jobs: "job_id" } as const
type Name = keyof typeof KEYS
export type Names = Record<Name, string>

export interface Scenario {
  name: string
  seed: Seed
  /** Changes the tables; what it returns is compared as a set of rows. */
  run(db: AnyDb, t: Names): Promise<unknown>
}

/** Test files share one live server, so each one names its tables with its own prefix. */
export function tablesOf(prefix: string) {
  const t: Names = {
    users: `${prefix}_users`,
    orders: `${prefix}_orders`,
    twins: `${prefix}_twins`,
    jobs: `${prefix}_jobs`,
  }
  // Computed table names have no literal type for the builders to follow.
  const schema: AnyDb = defineSchema({
    tables: {
      [t.users]: defineTable(t.users, {
        id: integer().primaryKey(),
        name: varchar(50),
        total: integer(),
        boss: integer(),
      }),
      [t.orders]: defineTable(t.orders, {
        id: integer().primaryKey(),
        user_id: integer().notNull(),
        amount: integer().notNull(),
      }),
      [t.twins]: defineTable(t.twins, {
        id: integer().primaryKey(),
        code: varchar(20).notNull().unique(),
        n: integer(),
      }),
      [t.jobs]: defineTable(t.jobs, {
        job_id: integer().primaryKey(),
        pri: integer().notNull(),
        state: varchar(20).notNull(),
      }),
    },
  })
  const create = [
    `CREATE TABLE ${t.users} (id INT NOT NULL PRIMARY KEY, name VARCHAR(50), total INT, boss INT)`,
    `CREATE TABLE ${t.orders} (id INT NOT NULL PRIMARY KEY, user_id INT NOT NULL, amount INT NOT NULL)`,
    `CREATE TABLE ${t.twins} (id INT NOT NULL PRIMARY KEY, code VARCHAR(20) NOT NULL UNIQUE, n INT)`,
    `CREATE TABLE ${t.jobs} (job_id INT NOT NULL PRIMARY KEY, pri INT NOT NULL, state VARCHAR(20) NOT NULL)`,
  ]
  const drop = Object.values(t).map((name) => `DROP TABLE IF EXISTS ${name}`)
  return { t, schema, create, drop }
}

const sorted = (rows: unknown): unknown =>
  Array.isArray(rows) ? rows.map((r) => JSON.stringify(r)).sort() : undefined

/** Seeds the tables, runs the scenario and returns every table with the returned rows. */
export async function play(db: AnyDb, t: Names, scenario: Scenario): Promise<unknown> {
  for (const name of Object.keys(KEYS) as Name[]) await db.deleteFrom(t[name]).allRows().exec()
  for (const [name, rows] of Object.entries(scenario.seed)) {
    await db
      .insertInto(t[name as Name])
      .values(rows)
      .exec()
  }
  const returned = sorted(await scenario.run(db, t))
  const tables: Record<string, unknown> = {}
  for (const [name, key] of Object.entries(KEYS)) {
    tables[name] = await db
      .selectFrom(t[name as Name])
      .selectAll()
      .orderBy(key)
      .many()
  }
  return { returned, tables }
}

const users: Seed["users"] = [
  { id: 1, name: "ann", total: 10, boss: 2 },
  { id: 2, name: "bob", total: 20, boss: 3 },
  { id: 3, name: "cat", total: null, boss: null },
]
const orders: Seed["orders"] = [
  { id: 1, user_id: 1, amount: 5 },
  { id: 2, user_id: 2, amount: 50 },
]
const twins: Seed["twins"] = [
  { id: 1, code: "a", n: 1 },
  { id: 2, code: "b", n: 2 },
]
const jobs: Seed["jobs"] = [
  { job_id: 1, pri: 5, state: "new" },
  { job_id: 2, pri: 3, state: "new" },
  { job_id: 3, pri: 1, state: "done" },
  { job_id: 4, pri: 4, state: "new" },
  { job_id: 5, pri: 2, state: "new" },
]

const rowsOf = (db: AnyDb, alias: string, rows: readonly Row[]) =>
  db.values(
    alias,
    rows,
    db.dialectName() === "pg" ? { cast: { id: "integer", total: "integer" } } : undefined,
  )

export const SOURCES: Scenario[] = [
  {
    name: "UPDATE from db.values()",
    seed: { users },
    run: (db, t) =>
      db
        .update(t.users)
        .from(
          rowsOf(db, "v", [
            { id: 1, total: 100 },
            { id: 3, total: 300 },
          ]),
        )
        .set(({ v }: Scope) => ({ total: v.total }))
        .where((s: Scope) => s[t.users].id.eq(s.v.id))
        .exec(),
  },
  {
    name: "UPDATE from a query",
    seed: { users, orders },
    run: (db, t) =>
      db
        .update(t.users)
        .from(
          db
            .selectFrom(t.orders)
            .select("user_id", "amount")
            .where((s: Scope) => s[t.orders].amount.gt(10))
            .as("agg"),
        )
        .set(({ agg }: Scope) => ({ total: agg.amount }))
        .where((s: Scope) => s[t.users].id.eq(s.agg.user_id))
        .exec(),
  },
  {
    name: "UPDATE from a table and db.values()",
    seed: { users, orders },
    run: (db, t) =>
      db
        .update(t.users)
        .from(t.orders, "o")
        .from(
          rowsOf(db, "v", [
            { id: 1, total: 7 },
            { id: 2, total: 8 },
          ]),
        )
        .set(({ o, v }: Scope) => ({ total: o.amount.add(v.total) }))
        .where((s: Scope) => s.o.user_id.eq(s[t.users].id).and(s.v.id.eq(s.o.id)))
        .exec(),
  },
  {
    name: "UPDATE from the table itself",
    seed: { users },
    run: (db, t) =>
      db
        .update(t.users)
        .from(t.users, "b")
        .set(({ b }: Scope) => ({ name: b.name }))
        .where((s: Scope) => s.b.id.eq(s[t.users].boss))
        .exec(),
  },
  {
    name: "DELETE using a table",
    seed: { users, orders },
    run: (db, t) =>
      db
        .deleteFrom(t.users)
        .using(t.orders, "o")
        .where((s: Scope) => s.o.user_id.eq(s[t.users].id).and(s.o.amount.gt(10)))
        .exec(),
  },
  {
    name: "DELETE using db.values() and a table",
    seed: { users, orders },
    run: (db, t) =>
      db
        .deleteFrom(t.users)
        .using(rowsOf(db, "v", [{ id: 1, total: 0 }]))
        .using(t.orders, "o")
        .where((s: Scope) => s.v.id.eq(s[t.users].id).and(s.o.user_id.eq(s[t.users].id)))
        .exec(),
  },
  {
    name: "DELETE with a join",
    seed: { users, orders },
    run: (db, t) =>
      db
        .deleteFrom(t.users)
        .innerJoin(t.orders, "o", (s: Scope) => s.o.user_id.eq(s[t.users].id))
        .where(({ o }: Scope) => o.amount.lt(10))
        .exec(),
  },
]

export const LIMITS: Scenario[] = [
  {
    name: "UPDATE changes the first two rows in order",
    seed: { jobs },
    run: (db, t) =>
      db
        .update(t.jobs)
        .set((s: Scope) => ({ state: "run", pri: s[t.jobs].pri.add(100) }))
        .where((s: Scope) => s[t.jobs].state.eq("new"))
        .orderBy("pri")
        .limit(2)
        .returning("job_id", "state", "pri")
        .many(),
  },
  {
    name: "DELETE removes the last two rows in order",
    seed: { jobs },
    run: (db, t) =>
      db
        .deleteFrom(t.jobs)
        .where((s: Scope) => s[t.jobs].state.eq("new"))
        .orderBy("pri", "DESC")
        .limit(2)
        .returning("job_id")
        .many(),
  },
]

const upsertRows = [
  { id: 1, name: "new ann", total: 1 },
  { id: 9, name: "new nine", total: 9 },
]

export const UPSERTS: Scenario[] = [
  {
    name: "doUpdate inserts, updates and returns the rows",
    seed: { users },
    run: (db, t) =>
      db
        .insertInto(t.users)
        .values(upsertRows)
        .onConflict(["id"])
        .doUpdate((s: Scope) => ({
          name: s.excluded.name,
          total: s[t.users].total.add(s.excluded.total),
        }))
        .returning("id", "name", "total")
        .many(),
  },
  {
    name: "doUpdate with a condition leaves the other rows and does not return them",
    seed: { users },
    run: (db, t) =>
      db
        .insertInto(t.users)
        .values([
          { id: 1, name: "x", total: 1 },
          { id: 2, name: "y", total: 99 },
        ])
        .onConflict(["id"])
        .doUpdate(
          ({ excluded }: Scope) => ({ total: excluded.total }),
          (s: Scope) => s[t.users].total.lt(s.excluded.total),
        )
        .returning("id", "total")
        .many(),
  },
  {
    name: "doUpdate on a second unique key",
    seed: { twins },
    run: (db, t) =>
      db
        .insertInto(t.twins)
        .values({ id: 9, code: "b", n: 90 })
        .onConflict(["code"])
        .doUpdate(({ excluded }: Scope) => ({ n: excluded.n }))
        .returning("id", "code", "n")
        .many(),
  },
  {
    name: "doNothing keeps the first of two rows with one key",
    seed: { users },
    run: (db, t) =>
      db
        .insertInto(t.users)
        .values([
          { id: 1, name: "skipped", total: 0 },
          { id: 7, name: "first", total: 1 },
          { id: 7, name: "second", total: 2 },
        ])
        .onConflict(["id"])
        .doNothing()
        .returning("id", "name")
        .many(),
  },
  {
    name: "doUpdate from a query",
    seed: {
      users,
      twins: [
        { id: 3, code: "c", n: 33 },
        { id: 4, code: "d", n: 44 },
      ],
    },
    run: (db, t) =>
      db
        .insertInto(t.users)
        .fromSelect(
          ["id", "name", "total"],
          db.selectFrom(t.twins).select((s: Scope) => ({
            id: s[t.twins].id,
            name: s[t.twins].code,
            total: s[t.twins].n,
          })),
        )
        .onConflict(["id"])
        .doUpdate(({ excluded }: Scope) => ({ total: excluded.total }))
        .returning("id", "name", "total")
        .many(),
  },
]

export const IGNORES: Scenario[] = [
  ["no clash", { id: 9, code: "z", n: 9 }],
  ["a clash on the primary key", { id: 1, code: "z", n: 9 }],
  ["a clash on the second unique key", { id: 9, code: "b", n: 9 }],
].map(([name, row]): Scenario => ({
  name: `onConflict() with ${name as string}`,
  seed: { twins },
  run: (db, t) =>
    db
      .insertInto(t.twins)
      .values(row as Row)
      .onConflict()
      .doNothing()
      .exec()
      .then(() => undefined),
}))
IGNORES.push({
  name: "onConflict() with several rows and one key",
  seed: { users },
  run: (db, t) =>
    db
      .insertInto(t.users)
      .values([
        { id: 1, name: "skipped", total: 0 },
        { id: 7, name: "first", total: 1 },
        { id: 7, name: "second", total: 2 },
      ])
      .onConflict()
      .doNothing()
      .exec()
      .then(() => undefined),
})

/** 1, 2, 3: a recursive CTE that starts at the first job. */
const numbers = (db: AnyDb, t: Names) =>
  db
    .selectFrom(t.jobs)
    .select((s: Scope) => ({ n: s[t.jobs].job_id }))
    .where((s: Scope) => s[t.jobs].job_id.eq(1))
    .unionAll(
      db
        .selectFrom("nums")
        .select(({ nums }: Scope) => ({ n: nums.n.add(1) }))
        .where(({ nums }: Scope) => nums.n.lt(3)),
    )
const inNumbers = (db: AnyDb, id: unknown) =>
  exists(
    db
      .selectFrom("nums")
      .select("n")
      .where(({ nums }: Scope) => nums.n.eq(id)),
  )

export const RECURSIVE_INSERT: Scenario = {
  name: "a recursive CTE feeds INSERT",
  seed: { jobs },
  run: (db, t) =>
    db
      .insertInto(t.users)
      .with("nums", numbers(db, t), { recursive: true })
      .fromSelect(
        ["id"],
        db.selectFrom("nums").select(({ nums }: Scope) => ({ id: nums.n })),
      )
      .exec(),
}

export const RECURSIVE_CHANGES: Scenario[] = [
  {
    name: "a recursive CTE feeds UPDATE",
    seed: { jobs, users },
    run: (db, t) =>
      db
        .update(t.users)
        .with("nums", numbers(db, t), { recursive: true })
        .set({ total: 0 })
        .where((s: Scope) => inNumbers(db, s[t.users].id))
        .exec(),
  },
  {
    name: "a recursive CTE feeds DELETE",
    seed: { jobs, users: [...users, { id: 8, name: "h", total: 8, boss: 1 }] },
    run: (db, t) =>
      db
        .deleteFrom(t.users)
        .with("nums", numbers(db, t), { recursive: true })
        .where((s: Scope) => inNumbers(db, s[t.users].id))
        .exec(),
  },
]
