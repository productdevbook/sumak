import { describe, expect, it } from "vitest"

import { statementInfoOf } from "../../src/driver/statement.ts"
import type { DriverCapabilities } from "../../src/driver/types.ts"
import { AllRowsError, ParameterLimitError } from "../../src/errors.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { and, exists, or, val } from "../../src/query/expression.ts"
import {
  caseOn,
  case_,
  concat,
  count,
  greatest,
  jsonBuildObject,
  percentileCont,
  position,
  power,
  rowNumber,
  sum,
  upper,
} from "../../src/query/functions.ts"
import { values } from "../../src/query/sources.ts"
import { sql } from "../../src/query/sql.ts"
import { statementKey } from "../../src/query/statement-key.ts"
import { withReplicas } from "../../src/replicas.ts"
import {
  bigint,
  boolean,
  customType,
  integer,
  jsonb,
  numeric,
  serial,
  text,
  timestamptz,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { SumakConfig } from "../../src/sumak.ts"
import { sumak } from "../../src/sumak.ts"
import type { CompiledQuery } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"
import { keyText } from "../helpers/statement-key.ts"
import { dialects } from "./fixture.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().sensitive(),
      age: integer().notNull().defaultTo(0),
      active: boolean().notNull().defaultTo(true),
      balance: numeric(12, 2),
      total: bigint(),
      seenAt: timestamptz(),
      settings: jsonb(),
    },
    posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
    pairs: { a: text(), b: text(), ab: text() },
  },
})

type Name = keyof typeof dialects
// The same query is built for every dialect, so its types are not one dialect's.
type Loose = any

const names = Object.keys(dialects) as Name[]

function make(name: Name, config: Partial<SumakConfig<typeof schema, any>> = {}): Loose {
  return sumak({ dialect: dialects[name], schema, ...config } as Loose)
}

/** An instance that counts the printers it makes: a statement from the cache makes none. */
function counting(name: Name): { readonly db: Loose; readonly printers: () => number } {
  let made = 0
  const dialect = {
    ...dialects[name],
    createPrinter() {
      made++
      return dialects[name].createPrinter()
    },
  }
  return { db: sumak({ dialect, schema } as Loose), printers: () => made }
}

interface Outcome {
  readonly query?: CompiledQuery
  readonly facts?: unknown
  readonly hidden?: unknown
  readonly label?: unknown
  readonly error?: string
}

function outcome(compile: () => CompiledQuery): Outcome {
  try {
    const query = compile()
    const info = statementInfoOf(query)
    return {
      query,
      facts: info?.facts,
      hidden: info?.sensitiveParams(query.params.length),
      label: info?.label,
    }
  } catch (error) {
    // Both sides of a comparison would have it.
    if (error instanceof ReferenceError) throw error
    return { error: String(error) }
  }
}

/** `name` joined to itself by a value. */
const joined = (users: Loose, by: string) => concat(users.name, by, users.name)

type Make = (db: Loose, n: number) => { toSQL(): CompiledQuery }

const day = (n: number): Date => new Date(Date.UTC(2024, 0, n + 1))

const queries: Record<string, Make> = {
  "every column": (db) => db.selectFrom("users").selectAll(),
  "a value": (db, n) =>
    db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }: Loose) => users.id.eq(n)),
  "values of each kind": (db, n) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }: Loose) =>
        and(
          users.name.eq(`n${n}`),
          users.active.eq(n % 2 === 0),
          users.balance.gt(`${n}.50`),
          users.total.lt(BigInt(n) * 10_000_000_000n),
          users.seenAt.gte(day(n)),
          users.age.between(n, n + 10),
        ),
      ),
  "a list": (db, n) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }: Loose) => users.id.in([n, n + 1, n + 2])),
  "the same value twice": (db) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }: Loose) => or(users.id.eq(5), users.age.eq(5))),
  "OR in AND": (db, n) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }: Loose) =>
        and(or(users.id.eq(n), users.name.eq("x")), or(users.age.lt(n), users.email.isNull())),
      ),
  "a join, an order and a page": (db, n) =>
    db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }: Loose) => posts.userId.eq(users.id))
      .select(({ users, posts }: Loose) => ({ name: users.name, title: posts.title }))
      .where(({ posts }: Loose) => posts.title.neq(`t${n}`))
      .orderBy(({ users }: Loose) => users.name)
      .limit(10)
      .offset(n * 10),
  "a value in the output": (db, n) =>
    db.selectFrom("users").select(({ users }: Loose) => ({ id: users.id, tag: val(n) })),
  "a subquery": (db, n) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }: Loose) =>
        exists(
          db
            .selectFrom("posts")
            .select("id")
            .where(({ posts }: Loose) => and(posts.userId.eq(users.id), posts.title.eq(`t${n}`))),
        ),
      ),
  "a labelled statement": (db, n) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }: Loose) => users.email.eq(`e${n}`))
      .label("by-email"),
  "a SQL template": (db, n) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }: Loose) => sql`${users.id} > ${n}`),
  "a SQL template around conditions with values": (db, n) =>
    db
      .selectFrom("users")
      .select(({ users }: Loose) => ({ id: users.id, zero: sql`0`, at: sql`strpos(name, '@')` }))
      .where(
        ({ users }: Loose) =>
          sql`${users.seenAt.gte(day(n))} AND NOT (${users.name.eq(`n${n}`)} OR ${users.age} > 2)`,
      ),
  "a SQL template with a query in it": (db, n) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }: Loose) => {
        const titled = db
          .selectFrom("posts")
          .select("id")
          .where(({ posts }: Loose) => and(posts.userId.eq(users.id), posts.title.eq(`t${n}`)))
        return sql`NOT ${exists(titled)}`
      }),
  "CASE, POSITION and POWER": (db, n) =>
    db.selectFrom("users").select(({ users }: Loose) => ({
      group: case_()
        .when(users.age.gte(n), n % 2 === 0 ? n : 1.5)
        .else_(sql`0`)
        .end(),
      word: caseOn(users.age).when(n, `n${n}`).end(),
      at: position(sql<string>`'@'`, users.name),
      found: position(`n${n}`, users.name),
      size: power(sql<number>`2`, n === 3 ? 2 ** 40 : n),
    })),
  "a grouped expression used again": (db, n) =>
    db
      .selectFrom("users")
      .groupBy(({ users }: Loose) => [joined(users, `s${n}`)])
      .select(({ users }: Loose) => ({
        x: joined(users, `s${n}`),
        loud: upper(joined(users, `s${n}`)),
      }))
      .having(({ users }: Loose) => joined(users, `s${n}`).neq(`s${n}`))
      .orderBy(({ users }: Loose) => joined(users, `s${n}`)),
  "a grouped expression beside one whose value is the same in one call": (db, n) =>
    db
      .selectFrom("users")
      .select(({ users }: Loose) => ({ x: joined(users, "s2") }))
      .groupBy(({ users }: Loose) => [joined(users, `s${n}`), users.name]),
  "a grouped expression and an equal value elsewhere": (db, n) =>
    db
      .selectFrom("users")
      .select(({ users }: Loose) => ({ x: joined(users, `s${n}`) }))
      .where(({ users }: Loose) => users.name.neq(`s${n}`))
      .groupBy(({ users }: Loose) => [joined(users, `s${n}`)]),
  "a distinct output ordered by a copy": (db, n) =>
    db
      .selectFrom("users")
      .orderBy(({ users }: Loose) => joined(users, "s2"))
      .select(({ users }: Loose) => ({ x: joined(users, `s${n}`) }))
      .distinct(),
  "functions that cast by the value": (db, n) =>
    db.selectFrom("users").select({
      top: greatest(n, n % 2 === 0 ? 1.5 : 1),
      n: count(n % 2 === 0 ? n : (`${n}` as Loose)),
      made: jsonBuildObject({ big: n === 3 ? 2n ** 70n : 1n, day: day(n) }),
    }),
  "a set operation": (db, n) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }: Loose) => users.id.eq(n))
      .union(db.selectFrom("posts").select("id")),
  "a set operation of three": (db, n) =>
    db
      .selectFrom("users")
      .select("id", "age")
      .where(({ users }: Loose) => users.age.gt(n))
      .unionAll(
        db.selectFrom("posts").select(({ posts }: Loose) => ({ id: posts.id, age: val(n) })),
      )
      .except(
        db
          .selectFrom("users")
          .select("id", "age")
          .where(({ users }: Loose) => users.name.eq(`n${n}`)),
      )
      .orderBy("id")
      .limit(3),
  "a WITH query": (db, n) =>
    db
      .with(
        "recent",
        db
          .selectFrom("posts")
          .select("id", "userId")
          .where(({ posts }: Loose) => posts.id.gt(n)),
      )
      .selectFrom("recent")
      .select("id")
      .where(({ recent }: Loose) => recent.userId.eq(n + 1)),
  "a lock": (db, n) => (byId(db, n) as Loose).lock({ mode: "update", skipLocked: true }),
  "windows, named and not": (db, n) =>
    db
      .selectFrom("posts")
      .where(({ posts }: Loose) => posts.id.gt(n))
      .window("w", ({ posts }: Loose) => ({
        partitionBy: [posts.userId],
        orderBy: [posts.id.desc()],
      }))
      .select(({ posts }: Loose) => ({
        id: posts.id,
        place: rowNumber().over("w"),
        total: sum(posts.id).over({ partitionBy: [posts.title] }),
      })),
  "a percentile": (db, n) =>
    db
      .selectFrom("users")
      .where(({ users }: Loose) => users.age.gt(n))
      .select(({ users }: Loose) => ({ p: percentileCont(0.5).withinGroup(users.age.asc()) })),
  "an upsert": (db, n) =>
    db
      .insertInto("users")
      .values({ id: n, name: `n${n}`, email: `e${n}` })
      .onConflict(["id"])
      .doUpdate({ name: `m${n}`, seenAt: day(n) }),
  "a merge": (db, n) =>
    db
      .mergeInto("users")
      .using("posts", "p", ({ users, p }: Loose) => p.userId.eq(users.id))
      .whenMatched(({ p }: Loose) => p.id.gt(n))
      .update({ name: `n${n}`, seenAt: day(n) })
      .whenNotMatched()
      .insert(({ p }: Loose) => ({ name: p.title, age: n, total: BigInt(n) })),
  "an update of a WITH query": (db, n) =>
    db
      .update("users")
      .with(
        "late",
        db
          .selectFrom("posts")
          .select("userId")
          .where(({ posts }: Loose) => posts.id.lt(n)),
      )
      .set({ age: n })
      .where(({ users }: Loose) => users.id.in(db.selectFrom("posts").select("userId").limit(5))),
  "an insert": (db, n) =>
    db.insertInto("users").values({
      name: `n${n}`,
      email: `e${n}`,
      age: n,
      active: true,
      balance: "1.50",
      total: 1n,
      seenAt: day(n),
      settings: { n },
    }),
  "an insert of rows": (db, n) =>
    db.insertInto("posts").values([1, 2, 3].map((i) => ({ userId: i + n, title: `t${i}` }))),
  "an insert with a column left out": (db, n) =>
    db.insertInto("users").values([{ name: "a", age: n }, { name: "b" }]),
  "an insert of null": (db, n) =>
    db.insertInto("users").values([
      { name: "a", email: null },
      { name: "b", email: `e${n}` },
    ]),
  "an update": (db, n) =>
    db
      .update("users")
      .set({ name: `n${n}`, seenAt: day(n), email: null })
      .where(({ users }: Loose) => users.id.eq(n)),
  "an update of every row": (db, n) => db.update("users").set({ age: n }).allRows(),
  "a delete": (db, n) => db.deleteFrom("users").where(({ users }: Loose) => users.id.eq(n)),
}

describe.each(names)("statements compiled again on %s", (name) => {
  it.each(Object.entries(queries))("%s is what a new instance compiles", (_title, query) => {
    const db = make(name)
    for (const n of [1, 2, 3, 4, 3, 1]) {
      expect(outcome(() => query(db, n).toSQL())).toEqual(
        outcome(() => query(make(name), n).toSQL()),
      )
    }
  })

  it.each([
    "values of each kind",
    "a set operation of three",
    "a WITH query",
    "windows, named and not",
    "an upsert",
    "a merge",
    "a lock",
    "a SQL template around conditions with values",
    "a SQL template with a query in it",
    "an insert with a column left out",
  ])("%s is not printed a third time", (title) => {
    const { db, printers } = counting(name)
    const run = (n: number): Outcome => outcome(() => queries[title]!(db, n).toSQL())
    run(1)
    run(2)
    run(3)
    const before = printers()
    const last = run(4)
    if (last.query !== undefined) expect(printers()).toBe(before)
    expect(last).toEqual(outcome(() => queries[title]!(make(name), 4).toSQL()))
  })
})

describe("the rows of an insert that leave out the same column", () => {
  it("are DEFAULT there in every call", () => {
    const db = make("pg")
    for (const n of [1, 2, 3]) {
      const rows = [{ name: "a", age: n }, { name: "b" }, { name: `c${n}` }]
      expect(db.insertInto("users").values(rows).toSQL()).toEqual({
        sql: 'INSERT INTO "users" ("name", "age") VALUES ($1, $2), ($3, DEFAULT), ($4, DEFAULT)',
        params: ["a", n, "b", `c${n}`],
      })
    }
  })
})

const lookalikes: Record<string, Make> = {
  "two columns": (db) => db.selectFrom("pairs").select("a", "b"),
  "one column of both letters": (db) => db.selectFrom("pairs").select("ab"),
  "columns the other way": (db) => db.selectFrom("pairs").select("b", "a"),
  distinct: (db) => db.selectFrom("pairs").select("a", "b").distinct(),
  alias: (db) => db.selectFrom("pairs", "p").select("a", "b"),
  "alias with a separator": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ "1:a": pairs.a, "2x": pairs.b })),
  "alias with another separator": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ "1": pairs.a, a2x: pairs.b })),
  "= string": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => pairs.a.eq("1")),
  "<> string": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => pairs.a.neq("1")),
  "= other column": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => pairs.b.eq("1")),
  "is null": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => pairs.a.isNull()),
  "is not null": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => pairs.a.isNull({ negate: true })),
  "one in the list": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => pairs.a.in(["1"])),
  "two in the list": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => pairs.a.in(["1", "2"])),
  "not in the list": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => pairs.a.in(["1", "2"], { negate: true })),
  "an empty list": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => pairs.a.in([])),
  "a AND b": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => and(pairs.a.eq("1"), pairs.b.eq("2"))),
  "a OR b": (db) =>
    db
      .selectFrom("pairs")
      .select("a")
      .where(({ pairs }: Loose) => or(pairs.a.eq("1"), pairs.b.eq("2"))),
  "limit 1": (db) => db.selectFrom("pairs").select("a").orderBy("a").limit(1),
  "limit 11": (db) => db.selectFrom("pairs").select("a").orderBy("a").limit(11),
  "limit 1 offset 1": (db) => db.selectFrom("pairs").select("a").orderBy("a").limit(1).offset(1),
  "ordered down": (db) => db.selectFrom("pairs").select("a").orderBy("a", "DESC").limit(1),
  "one row": (db) => db.insertInto("pairs").values({ a: "1", b: "2" }),
  "two rows": (db) =>
    db.insertInto("pairs").values([
      { a: "1", b: "2" },
      { a: "3", b: "4" },
    ]),
  "null in the first row": (db) =>
    db.insertInto("pairs").values([
      { a: null, b: "2" },
      { a: "3", b: "4" },
    ]),
  "null in the second row": (db) =>
    db.insertInto("pairs").values([
      { a: "1", b: "2" },
      { a: null, b: "4" },
    ]),
  "output of an integer": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ a: pairs.a, v: val(1) })),
  "output of a larger integer": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ a: pairs.a, v: val(2147483648) })),
  "output of a fraction": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ a: pairs.a, v: val(1.5) })),
  "output of a string": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ a: pairs.a, v: val("1") })),
  "output of a boolean": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ a: pairs.a, v: val(true) })),
  "output of null": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ a: pairs.a, v: val(null) })),
  "output of a date": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ a: pairs.a, v: val(day(1)) })),
  "output of a bigint": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ a: pairs.a, v: val(1n as Loose) })),
  ...Object.fromEntries(
    Object.entries<[unknown, unknown]>({
      integers: [1, 2],
      strings: ["a", "b"],
      "an integer and a fraction": [1, 2.5],
      "a fraction and an integer": [2.5, 1],
      "an integer and null": [1, null],
      booleans: [true, false],
      dates: [day(1), day(2)],
      bigints: [1n, 2n],
      "bigints past 64 bits": [1n, 2n ** 70n],
    }).flatMap(([title, [a, b]]): [string, Make][] => [
      [
        `greatest of ${title}`,
        (db) => db.selectFrom("pairs").select({ v: greatest(a as Loose, b as Loose) }),
      ],
      [`count of ${title}`, (db) => db.selectFrom("pairs").select({ v: count(a), w: count(b) })],
    ]),
  ),
  "a union": (db) => {
    const pairs = db.selectFrom("pairs").select("a")
    return pairs.union(pairs)
  },
  "a union of all": (db) => {
    const pairs = db.selectFrom("pairs").select("a")
    return pairs.unionAll(pairs)
  },
  "a union of a union": (db) => {
    const pairs = db.selectFrom("pairs").select("a")
    return pairs.union(pairs.union(pairs))
  },
  "a union with a union": (db) => {
    const pairs = db.selectFrom("pairs").select("a")
    return pairs.union(pairs).union(pairs)
  },
  "SQL text": (db) => db.selectFrom("pairs").select({ v: sql`a` }),
  "SQL text with a separator": (db) => db.selectFrom("pairs").select({ v: sql`1:a` }),
  "SQL text that is a literal": (db) => db.selectFrom("pairs").select({ v: sql`'a'` }),
  "a literal": (db) => db.selectFrom("pairs").select({ v: sql.lit("a") }),
  "a literal in SQL text": (db) => db.selectFrom("pairs").select({ v: sql`${sql.lit("a")}` }),
  "a value in SQL text": (db) => db.selectFrom("pairs").select({ v: sql`${"a"}` }),
  "another value in SQL text": (db) => db.selectFrom("pairs").select({ v: sql`${"b"}` }),
  "a column in SQL text": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ v: sql`${pairs.a}` })),
  "another column in SQL text": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ v: sql`${pairs.b}` })),
  "a call in SQL text": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ v: sql`(${upper(pairs.a)})` })),
  "another call in SQL text": (db) =>
    db.selectFrom("pairs").select(({ pairs }: Loose) => ({ v: sql`(${upper(pairs.b)})` })),
  "a name in SQL text": (db) => db.selectFrom("pairs").select({ v: sql.id("a") }),
  "label x": (db) => db.selectFrom("pairs").select("a").label("x"),
  "label y": (db) => db.selectFrom("pairs").select("a").label("y"),
}

describe.each(names)("statements that look alike on %s", (name) => {
  it("never get the text, the parameters or the facts of each other", () => {
    const db = make(name)
    const expected = Object.entries(lookalikes).map(([title, query]) => [
      title,
      outcome(() => query(make(name), 0).toSQL()),
    ])
    for (let round = 0; round < 3; round++) {
      expect(
        Object.entries(lookalikes).map(([title, query]) => [
          title,
          outcome(() => query(db, 0).toSQL()),
        ]),
      ).toEqual(expected)
    }
  })
})

describe("statementKey", () => {
  it("differs for each statement that looks like another", () => {
    const db = make("pg")
    const keys = Object.values(lookalikes)
      .map((query) => keyText(statementKey((query(db, 0) as Loose).build())))
      .filter((key) => key !== undefined)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys.length).toBeGreaterThan(25)
  })

  it("holds no bound value", () => {
    const db = make("pg")
    const key = statementKey(
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }: Loose) => users.email.eq("private@example.com"))
        .build(),
    )
    expect(keyText(key)).toContain('"email"')
    expect(keyText(key)).not.toContain("private")
    expect(key?.params.map((p) => p.value)).toEqual(["private@example.com"])
  })

  it("is the same for lists of one length and rows of one shape", () => {
    const db = make("pg")
    const text = (rows: unknown[]): string | undefined =>
      keyText(statementKey(db.insertInto("posts").values(rows).build()))
    expect(text([{ userId: 1, title: "a" }])).toBe(text([{ userId: 2, title: "b" }]))
    expect(text([{ userId: 1, title: "a" }])).not.toBe(
      text([
        { userId: 1, title: "a" },
        { userId: 2, title: "b" },
      ]),
    )
  })

  it("tells values apart whose type decides the text", () => {
    const db = make("pg")
    const text = (...args: unknown[]): string =>
      db
        .selectFrom("pairs")
        .select({ v: greatest(...(args as [Loose, Loose])) })
        .toSQL().sql
    const cold = [text(1, 2), text("a", "b"), text(1n, 2n ** 70n)]
    expect(cold).toEqual([
      'SELECT GREATEST($1::int4, $2::int4) AS "v" FROM "pairs"',
      'SELECT GREATEST($1, $2) AS "v" FROM "pairs"',
      'SELECT GREATEST($1::numeric, $2::numeric) AS "v" FROM "pairs"',
    ])
    for (let i = 0; i < 3; i++) {
      expect([text(3, 4), text("c", "d"), text(3n, 2n ** 71n)]).toEqual(cold)
      expect(text(3n, 4n)).toBe('SELECT GREATEST($1::int8, $2::int8) AS "v" FROM "pairs"')
    }
  })

  it("tells an integer that int8 holds from a larger one", () => {
    const db = make("pg")
    const text = (n: number): string =>
      db
        .selectFrom("pairs")
        .select("a")
        .where(({ pairs }: Loose) => pairs.a.eq(greatest(1, n)))
        .toSQL().sql
    for (let i = 0; i < 3; i++) {
      expect(text(3e9 + i)).toContain("GREATEST($1::int8, $2::int8)")
      expect(text(1e300)).toContain("GREATEST($1::numeric, $2::numeric)")
    }
  })

  it("refuses what it does not cover", () => {
    const db = make("pg")
    const users = db.selectFrom("users").select("id")
    for (const query of [
      users.where(() => sql`${1} = 1`),
      users.distinctOn("name").orderBy("name"),
      users.innerJoin(values("v", [{ n: 1 }]), ({ users: u, v }: Loose) => v.n.eq(u.id)),
      users.union(db.with("p", users).selectFrom("p").select("id")),
    ]) {
      expect(statementKey(query.build())).toBeUndefined()
    }
  })
})

/** Compiles a statement often enough for its text to be kept. */
function warm(query: () => { toSQL(): CompiledQuery }): void {
  for (let i = 0; i < 3; i++) query().toSQL()
}

const byId = (db: Loose, id: unknown): { toSQL(): CompiledQuery } =>
  db
    .selectFrom("users")
    .select("id")
    .where(({ users }: Loose) => users.id.eq(id))

describe("what still happens for a statement whose text is kept", () => {
  it("refuses a value the printer refuses, with the same error", () => {
    const db = make("pg")
    const seenAt = (at: Loose, value: unknown): { toSQL(): CompiledQuery } =>
      at
        .selectFrom("users")
        .select("id")
        .where(({ users }: Loose) => users.seenAt.eq(value))
    warm(() => seenAt(db, day(1)))
    const bad = new Date(Number.NaN)
    const got = outcome(() => seenAt(db, bad).toSQL())
    expect(got.error).toBeDefined()
    expect(got).toEqual(outcome(() => seenAt(make("pg"), bad).toSQL()))
    expect(outcome(() => byId(db, Number.NaN).toSQL())).toEqual(
      outcome(() => byId(make("pg"), Number.NaN).toSQL()),
    )
  })

  it("runs a hook registered later", () => {
    const db = make("pg")
    warm(() => byId(db, 1))
    const seen: string[] = []
    const off = db.hook("query:after", (ctx: Loose) => {
      seen.push(ctx.query.sql)
    })
    const { sql: text } = byId(db, 2).toSQL()
    expect(seen).toEqual([text])
    off()
    byId(db, 3).toSQL()
    expect(seen).toHaveLength(1)
  })

  it("runs the plugins of an instance made from it", () => {
    const db = make("pg")
    warm(() => byId(db, 1))
    let calls = 0
    const plugin: SumakPlugin = {
      name: "spy",
      transformNode(node) {
        calls++
        return node
      },
    }
    byId(db.use(plugin), 1).toSQL()
    expect(calls).toBeGreaterThan(0)
    expect(byId(db.withSchema("other"), 1).toSQL().sql).toContain('"other"."users"')
    expect(byId(db, 1).toSQL().sql).not.toContain("other")
  })

  it.each<[string, Name, Make, Make]>([
    [
      "BETWEEN SYMMETRIC",
      "mysql",
      (db, n) =>
        db
          .selectFrom("users")
          .select("id")
          .where(({ users }: Loose) => users.age.between(n, 9)),
      (db, n) =>
        db
          .selectFrom("users")
          .select("id")
          .where(({ users }: Loose) => users.age.between(n, 9, { symmetric: true })),
    ],
    [
      "FULL OUTER JOIN",
      "mysql",
      (db) =>
        db
          .selectFrom("users")
          .leftJoin("posts", ({ users, posts }: Loose) => posts.userId.eq(users.id))
          .select(({ users }: Loose) => ({ id: users.id })),
      (db) =>
        db
          .selectFrom("users")
          .fullJoin("posts", ({ users, posts }: Loose) => posts.userId.eq(users.id))
          .select(({ users }: Loose) => ({ id: users.id })),
    ],
    [
      "RETURNING on UPDATE",
      "mysql",
      (db, n) => db.update("users").set({ age: n }).allRows(),
      (db, n) => db.update("users").set({ age: n }).allRows().returning("id"),
    ],
    [
      "INSERT OR IGNORE",
      "pg",
      (db, n) => db.insertInto("pairs").values({ a: `${n}` }),
      (db, n) =>
        db
          .insertInto("pairs")
          .values({ a: `${n}` })
          .orIgnore(),
    ],
    [
      "GROUP BY of a value",
      "mssql",
      (db) =>
        db
          .selectFrom("pairs")
          .select("a")
          .groupBy(({ pairs }: Loose) => [pairs.a]),
      (db, n) =>
        db
          .selectFrom("pairs")
          .select({ v: val(n) })
          .groupBy(() => [val(n)]),
    ],
  ])("refuses %s on %s every time, as the first time", (feature, name, allowed, refused) => {
    const db = make(name)
    warm(() => allowed(db, 1))
    const first = outcome(() => refused(make(name), 1).toSQL())
    expect(first.error).toContain(feature)
    for (const n of [1, 2, 3, 4]) {
      expect(outcome(() => refused(db, n).toSQL())).toEqual(first)
      expect(outcome(() => allowed(db, n).toSQL()).error).toBeUndefined()
    }
  })

  it("refuses an UPDATE and a DELETE without a condition", () => {
    const db = make("pg")
    warm(() => db.update("users").set({ age: 1 }).allRows())
    warm(() => db.deleteFrom("users").allRows())
    for (let i = 0; i < 3; i++) {
      expect(() => db.update("users").set({ age: 1 }).toSQL()).toThrow()
      expect(() => db.deleteFrom("users").toSQL()).toThrow()
    }
  })

  it("refuses SQL text that is true as the condition of a write, after one that is not", () => {
    const db = make("pg")
    const by = (at: Loose, text: string): { toSQL(): CompiledQuery } =>
      at.deleteFrom("users").where(() => sql.unsafe(text))
    warm(() => by(db, "age > 1"))
    for (let i = 0; i < 3; i++) {
      expect(() => by(db, "1 = 1").toSQL()).toThrow(AllRowsError)
      expect(by(db, "age > 1").toSQL().sql).toBe('DELETE FROM "users" WHERE age > 1')
    }
  })

  it("lays out pretty and debug text as before", () => {
    const db = make("pg")
    warm(() => byId(db, 1))
    const query = (at: Loose): Loose => byId(at, 7)
    expect(query(db).toSQL({ pretty: true })).toEqual(query(make("pg")).toSQL({ pretty: true }))
    expect(query(db).toDebugSQL()).toBe(query(make("pg")).toDebugSQL())
  })

  it("does not share the parameters of two calls", () => {
    const db = make("mssql")
    const query = (n: number): CompiledQuery => queries["values of each kind"]!(db, n).toSQL()
    warm(() => queries["values of each kind"]!(db, 1))
    const first = query(1) as Loose
    const { length } = first.params
    first.params.push("extra")
    first.paramTypes?.splice(0)
    first.sql = "changed"
    expect(query(1)).toEqual(queries["values of each kind"]!(make("mssql"), 1).toSQL())
    expect(query(1).params).toHaveLength(length)
  })

  it("keeps to maxParameters", () => {
    const db = make("pg", { maxParameters: 2 })
    const list = (ids: number[]): { toSQL(): CompiledQuery } =>
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }: Loose) => users.id.in(ids))
    warm(() => list([1, 2]))
    for (let i = 0; i < 3; i++) expect(() => list([1, 2, 3]).toSQL()).toThrow()
  })

  it("decodes the rows", async () => {
    const driver = mockDriver("sqlite", {
      query: async () => [{ id: 1, active: 1, total: "9007199254740993" }],
      execute: async () => ({ affected: 1 }),
      connection: "single" as const,
    })
    const db = make("sqlite", { driver } as Loose)
    const rows: unknown[] = []
    for (let i = 0; i < 5; i++) {
      rows.push(
        await db
          .selectFrom("users")
          .select("id", "active", "total")
          .where(({ users }: Loose) => users.id.eq(i))
          .many(),
      )
    }
    expect(rows).toEqual(Array.from({ length: 5 }, () => rows[0]))
    expect((rows[0] as Loose)[0].active).toBe(true)
  })

  it("makes the plan of the rows once for the statements of one text", async () => {
    const driver = mockDriver("sqlite", {
      query: async () => [{ id: 1, active: 1 }],
      execute: async () => ({ affected: 1 }),
      connection: "single" as const,
    })
    const db = make("sqlite", { driver } as Loose)
    let plans = 0
    const plan = db.resultPlan.bind(db)
    db.resultPlan = (node: unknown) => {
      plans++
      return plan(node)
    }
    const read = (id: number): Promise<Loose[]> =>
      db
        .selectFrom("users")
        .select("id", "active")
        .where(({ users }: Loose) => users.id.eq(id))
        .many()
    for (let i = 0; i < 3; i++) await read(i)
    const before = plans
    for (let i = 0; i < 3; i++) expect((await read(i))[0].active).toBe(true)
    expect(plans).toBe(before)
    const seen: unknown[] = []
    db.hook("result:transform", (rows: unknown[], ctx: Loose) => {
      seen.push(ctx.node.where.right.value)
      return rows
    })
    await read(8)
    await read(9)
    expect(seen).toEqual([8, 9])
  })

  it("filters by the tenant of each call, also what was compiled without the plugin", () => {
    const db = make("pg")
    const titles = (at: Loose): CompiledQuery => at.selectFrom("posts").select("title").toSQL()
    for (let i = 0; i < 3; i++) titles(db)
    let tenant = 0
    const scoped = db.use(
      multiTenant({ tables: ["posts"], column: "userId", tenantId: () => tenant }),
    )
    for (tenant = 1; tenant < 5; tenant++) {
      expect(titles(scoped)).toEqual({
        sql: 'SELECT "title" FROM "posts" WHERE ("userId" = $1)',
        params: [tenant],
      })
      expect(titles(db).sql).toBe('SELECT "title" FROM "posts"')
    }
  })

  it("binds in the form each replica's driver takes, whatever the primary has compiled", () => {
    const driver = (over: Partial<DriverCapabilities>) =>
      mockDriver("pg", { query: async () => [], execute: async () => ({ affected: 0 }) }, over)
    const db = withReplicas(make("pg", { driver: driver({}) } as Loose), [
      driver({ integers: "safe" }),
      driver({ maxParameters: 1 }),
    ]) as Loose
    const [safe, small] = [db.replica, db.replica]
    const totals = (at: Loose, ...total: bigint[]): CompiledQuery =>
      at
        .selectFrom("users")
        .select("id")
        .where(({ users }: Loose) => users.total.in(total))
        .toSQL()
    for (let i = 0; i < 3; i++) expect(totals(db, 1n, 2n).params).toEqual(["1", "2"])
    for (let i = 0; i < 4; i++) {
      expect(totals(safe, 1n, 2n).params).toEqual([1n, 2n])
      expect(() => totals(small, 1n, 2n)).toThrow(ParameterLimitError)
      expect(totals(small, 1n).params).toEqual(["1"])
      expect(totals(db, 1n, 2n).params).toEqual(["1", "2"])
    }
  })

  it("keeps no text whose parameters come out another way each time", () => {
    let calls = 0
    const counted = customType<{ data: string }>({
      dataType: "text",
      codec: {
        name: "counted",
        encode: (value) => `${String(value)}#${calls++}`,
        decode: (value) => String(value),
      },
    })
    const db = sumak({
      dialect: dialects.pg,
      schema: defineSchema({ tables: { logs: { line: counted().notNull() } } }),
    })
    for (let i = 0; i < 5; i++) {
      const before = calls
      const { params } = db.insertInto("logs").values({ line: "a" }).toSQL()
      expect(params).toEqual([`a#${before}`])
    }
  })

  it("holds when the codec is another one in each call", () => {
    const db = make("pg")
    const bound = (mark: string): CompiledQuery => {
      const codec = {
        name: "mine",
        encode: (value: unknown) => `${mark}${String(value)}`,
        decode: (value: unknown) => value,
      }
      const node = db.selectFrom("users").select("id").build()
      const value = { type: "param", index: 0, value: "x", codec }
      const where = {
        type: "binary_op",
        op: "=",
        left: { type: "column_ref", column: "name" },
        right: value,
      }
      return db.internals().ctx.compile({ ...node, where })
    }
    for (let i = 0; i < 20; i++) expect(bound(`${i}:`).params).toEqual([`${i}:x`])
  })

  it("holds when more statements are compiled than are kept", () => {
    const db = make("pg")
    for (let i = 1; i <= 700; i++) {
      const query = (at: Loose): CompiledQuery =>
        at.selectFrom("users").select("id").orderBy("id").limit(i).toSQL()
      query(db)
      query(db)
      expect(query(db).params).toEqual([i])
    }
    expect(byId(db, 1).toSQL()).toEqual(byId(make("pg"), 1).toSQL())
  })
})
