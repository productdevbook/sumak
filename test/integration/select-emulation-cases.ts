import { expect } from "vitest"

import { max } from "../../src/query/functions.ts"
import { integer, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"

type AnyDb = any

export const SELECT_TABLES = ["sel_emp", "sel_dept"] as const

export const selectSchema = defineSchema({
  casing: "snake_case",
  tables: {
    sel_dept: { id: integer().primaryKey(), title: varchar(20).notNull() },
    sel_emp: {
      id: integer().primaryKey(),
      deptId: integer().notNull(),
      fullName: varchar(20).notNull(),
      score: integer(),
      rank: integer().name("emp_rank").notNull(),
    },
  },
})

export const SELECT_SETUP = [
  "CREATE TABLE sel_dept (id INT NOT NULL PRIMARY KEY, title VARCHAR(20) NOT NULL)",
  "CREATE TABLE sel_emp (id INT NOT NULL PRIMARY KEY, dept_id INT NOT NULL, full_name VARCHAR(20) NOT NULL, score INT NULL, emp_rank INT NOT NULL)",
  "INSERT INTO sel_dept (id, title) VALUES (1, 'red'), (2, 'green'), (3, 'blue'), (4, 'empty')",
  "INSERT INTO sel_emp (id, dept_id, full_name, score, emp_rank) VALUES (1, 1, 'ann', 10, 8), (2, 1, 'bob', NULL, 7), (3, 1, 'cid', 30, 6), (4, 2, 'dee', 5, 5), (5, 2, 'eve', 7, 4), (6, 3, 'fay', NULL, 3), (7, 3, 'gus', NULL, 2), (8, 3, 'hal', 1, 1)",
]

interface Case {
  readonly query: (db: AnyDb) => { many(): Promise<unknown[]> }
  readonly rows: readonly unknown[]
}

/** Each query returns `rows`, in that order, on every engine that has the construct. */
export const distinctOnCases: Record<string, Case> = {
  "a nullable sort key, descending: NULL comes first": {
    query: (db) =>
      db
        .selectFrom("sel_emp")
        .select("id", "fullName")
        .distinctOn("deptId")
        .orderBy("deptId")
        .orderBy("score", "DESC")
        .orderBy("id"),
    rows: [
      { id: 2, fullName: "bob" },
      { id: 5, fullName: "eve" },
      { id: 6, fullName: "fay" },
    ],
  },
  "a nullable sort key, ascending: NULL comes last": {
    query: (db) =>
      db
        .selectFrom("sel_emp")
        .select("id", "score")
        .distinctOn("deptId")
        .orderBy("deptId", "DESC")
        .orderBy("score"),
    rows: [
      { id: 8, score: 1 },
      { id: 4, score: 5 },
      { id: 1, score: 10 },
    ],
  },
  "a filter, LIMIT and OFFSET": {
    query: (db) =>
      db
        .selectFrom("sel_emp")
        .select("id", "deptId")
        .where(({ sel_emp }: AnyDb) => sel_emp.id.gt(1))
        .distinctOn("deptId")
        .orderBy("deptId")
        .orderBy("score", "DESC")
        .orderBy("id", "DESC")
        .limit(1)
        .offset(1),
    rows: [{ id: 5, deptId: 2 }],
  },
  "an output named like the column the window reads": {
    query: (db) =>
      db
        .selectFrom("sel_emp")
        .select(({ sel_emp }: AnyDb) => ({ who: sel_emp.id, emp_rank: sel_emp.score }))
        .distinctOn("deptId")
        .orderBy("deptId")
        .orderBy(({ sel_emp }: AnyDb) => sel_emp.rank.add(0).asc()),
    rows: [
      { who: 3, emp_rank: 30 },
      { who: 5, emp_rank: 7 },
      { who: 8, emp_rank: 1 },
    ],
  },
  "groups ordered by an aggregate": {
    query: (db) =>
      db
        .selectFrom("sel_emp")
        .select(({ sel_emp }: AnyDb) => ({ deptId: sel_emp.deptId, best: max(sel_emp.score) }))
        .groupBy("deptId")
        .distinctOn("deptId")
        .orderBy("deptId")
        .orderBy("best", "DESC"),
    rows: [
      { deptId: 1, best: 30 },
      { deptId: 2, best: 7 },
      { deptId: 3, best: 1 },
    ],
  },
  "a join, with the query as a source": {
    query: (db) =>
      db
        .selectFrom(
          db
            .selectFrom("sel_emp")
            .innerJoin("sel_dept", ({ sel_emp, sel_dept }: AnyDb) => sel_dept.id.eq(sel_emp.deptId))
            .select(({ sel_emp, sel_dept }: AnyDb) => ({ title: sel_dept.title, id: sel_emp.id }))
            .distinctOn(({ sel_dept }: AnyDb) => sel_dept.title)
            .orderBy(({ sel_dept, sel_emp }: AnyDb) => [
              sel_dept.title.asc(),
              sel_emp.score.desc(),
              sel_emp.id.desc(),
            ])
            .as("top"),
        )
        .select("title", "id")
        .orderBy("title"),
    rows: [
      { title: "blue", id: 7 },
      { title: "green", id: 5 },
      { title: "red", id: 2 },
    ],
  },
  "a CTE, and two keys written in another order": {
    query: (db) =>
      db
        .with("ranked", db.selectFrom("sel_emp").select("id", "deptId", "rank"))
        .selectFrom("ranked")
        .select("id")
        .distinctOn("deptId", "rank")
        .orderBy("rank")
        .orderBy("deptId")
        .limit(2),
    rows: [{ id: 8 }, { id: 7 }],
  },
}

/** The best paid of each department, through a lateral join. */
export const applyCases: Record<string, Case> = {
  "top 1 per group, inner": {
    query: (db) =>
      db
        .selectFrom("sel_dept")
        .innerJoinLateral(({ sel_dept }: AnyDb) => best(db, sel_dept, 1))
        .select(({ sel_dept, best: b }: AnyDb) => ({ title: sel_dept.title, name: b.fullName }))
        .orderBy(({ sel_dept }: AnyDb) => sel_dept.id.asc()),
    rows: [
      { title: "red", name: "cid" },
      { title: "green", name: "eve" },
      { title: "blue", name: "hal" },
    ],
  },
  "top 1 per group, left": {
    query: (db) =>
      db
        .selectFrom("sel_dept")
        .leftJoinLateral(({ sel_dept }: AnyDb) => best(db, sel_dept, 1))
        .select(({ sel_dept, best: b }: AnyDb) => ({ title: sel_dept.title, name: b.fullName }))
        .orderBy(({ sel_dept }: AnyDb) => sel_dept.id.asc()),
    rows: [
      { title: "red", name: "cid" },
      { title: "green", name: "eve" },
      { title: "blue", name: "hal" },
      { title: "empty", name: null },
    ],
  },
  "top 2 per group, cross": {
    query: (db) =>
      db
        .selectFrom("sel_dept")
        .crossJoinLateral(({ sel_dept }: AnyDb) => best(db, sel_dept, 2))
        .select(({ best: b }: AnyDb) => ({ id: b.id }))
        .orderBy(({ best: b }: AnyDb) => b.id.asc()),
    rows: [{ id: 1 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 8 }],
  },
}

function best(db: AnyDb, dept: AnyDb, n: number) {
  return db
    .selectFrom("sel_emp")
    .select("id", "fullName")
    .where(({ sel_emp }: AnyDb) => sel_emp.deptId.eq(dept.id))
    .where(({ sel_emp }: AnyDb) => sel_emp.score.isNull({ negate: true }))
    .orderBy("score", "DESC")
    .limit(n)
    .as("best")
}

/** Runs the case on the engine and on PostgreSQL and compares both with the written rows. */
export async function expectSameRows(one: Case, engine: AnyDb, pg: AnyDb): Promise<void> {
  expect(await one.query(pg).many()).toEqual(one.rows)
  expect(await one.query(engine).many()).toEqual(one.rows)
}
