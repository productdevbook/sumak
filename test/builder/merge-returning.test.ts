import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { mergeActionMssql } from "../../src/query/functions-mssql.ts"
import { mergeAction } from "../../src/query/functions-pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      status: text().notNull().defaultTo("active"),
    },
    staging: {
      sid: serial().primaryKey(),
      sname: text().notNull(),
      sstatus: text().notNull(),
    },
  },
})

const pgDb = sumak({ dialect: pgDialect({ version: 17 }), schema })
const mssqlDb = sumak({ dialect: mssqlDialect(), schema })

const pgPrinter = new PgPrinter(pgDialect({ version: 17 }))
const mssqlPrinter = new MssqlPrinter(mssqlDialect({ version: 2022 }))

type ColumnRef = { type: "column_ref"; column: string; table?: string }

function mergeNode<Db extends typeof pgDb | typeof mssqlDb>(db: Db) {
  return db.mergeInto("users").using("staging", "s", ({ users, s }) => users.id.eq(s.sid))
}

// ─── AST + printer surface ────────────────────────────────────────────

describe("MergeNode.returning (printer surface)", () => {
  it("PG: appends RETURNING <cols> after the WHEN clauses", () => {
    const node = {
      ...mergeNode(pgDb)
        .whenMatched()
        .update(({ s }) => ({ name: s.sname }))
        .build(),
      returning: [
        { type: "column_ref", column: "id" },
        { type: "column_ref", column: "name" },
      ] satisfies ColumnRef[],
    }

    const r = pgPrinter.print(node)
    expect(r.sql).toMatch(/WHEN MATCHED THEN UPDATE SET .* RETURNING "id", "name"$/s)
  })

  it("PG: RETURNING merge_action() projects the branch token", () => {
    const node = {
      ...mergeNode(pgDb)
        .whenMatched()
        .update(({ s }) => ({ name: s.sname }))
        .whenNotMatched()
        .insert(({ s }) => ({ name: s.sname }))
        .build(),
      returning: [
        mergeAction().node,
        { type: "column_ref", column: "id" },
        { type: "column_ref", column: "name" },
      ] satisfies unknown[],
    }

    const r = pgPrinter.print(node as never)
    expect(r.sql).toContain("MERGE_ACTION()")
    expect(r.sql).toContain('RETURNING MERGE_ACTION(), "id", "name"')
  })

  it("PG: per-branch WHEN AND conditions still emit RETURNING at the tail", () => {
    const node = {
      ...mergeNode(pgDb)
        .whenMatched(({ users }) => users.status.eq("active"))
        .update({ name: "renamed" })
        .whenNotMatched()
        .insert({ name: "new" })
        .build(),
      returning: [{ type: "column_ref", column: "id" }] satisfies ColumnRef[],
    }

    const r = pgPrinter.print(node)
    expect(r.sql).toMatch(/WHEN NOT MATCHED THEN INSERT.* RETURNING "id"$/s)
    expect(r.params).toEqual(["active", "renamed", "new"])
  })

  it("MSSQL: emits OUTPUT INSERTED.<col> at the tail (default prefix)", () => {
    const node = {
      ...mergeNode(mssqlDb).whenMatched().update({ name: "Bob" }).build(),
      returning: [{ type: "column_ref", column: "id" }] satisfies ColumnRef[],
    }

    const r = mssqlPrinter.print(node)
    expect(r.sql).not.toContain("RETURNING")
    expect(r.sql).toMatch(/WHEN MATCHED THEN UPDATE SET .* OUTPUT INSERTED\.\[id\];$/s)
    expect(r.params).toEqual(["Bob"])
  })

  it("MSSQL: OUTPUT $action emits the pseudo-column verbatim", () => {
    const node = {
      ...mergeNode(mssqlDb)
        .whenMatched()
        .update(({ s }) => ({ name: s.sname }))
        .whenNotMatched()
        .insert(({ s }) => ({ name: s.sname }))
        .build(),
      returning: [
        mergeActionMssql().node,
        { type: "column_ref", column: "id" },
      ] satisfies unknown[],
    }

    const r = mssqlPrinter.print(node as never)
    expect(r.sql).toContain("$action")
    expect(r.sql).not.toContain("$action()")
    expect(r.sql).toContain("OUTPUT $action, INSERTED.[id]")
  })

  it("MSSQL: explicit DELETED.col prefix passes through unchanged", () => {
    const node = {
      ...mergeNode(mssqlDb).whenMatched().update({ name: "Bob" }).build(),
      returning: [
        { type: "column_ref", column: "id" },
        { type: "column_ref", column: "email", table: "DELETED" },
      ] satisfies ColumnRef[],
    }

    const r = mssqlPrinter.print(node)
    expect(r.sql).toContain("OUTPUT INSERTED.[id], [DELETED].[email]")
    expect(r.sql).not.toContain("INSERTED.[DELETED]")
  })

  it("MSSQL: bare MERGE (no RETURNING) is unchanged", () => {
    const node = mergeNode(mssqlDb).whenMatched().update({ name: "Bob" }).build()

    const r = mssqlPrinter.print(node)
    expect(r.sql).toContain("[users]")
    expect(r.sql).not.toContain("OUTPUT")
    expect(r.sql).not.toContain("RETURNING")
  })

  it("MSSQL: returning a star defaults to OUTPUT INSERTED.*", () => {
    const node = {
      ...mergeNode(mssqlDb).whenMatched().update({ name: "Bob" }).build(),
      returning: [{ type: "star" }] satisfies unknown[],
    }

    const r = mssqlPrinter.print(node as never)
    expect(r.sql).toContain("OUTPUT INSERTED.*")
  })

  it("returning() accumulates across chained calls", () => {
    const q = mergeNode(pgDb)
      .whenMatched()
      .update(({ s }) => ({ name: s.sname }))
      .returning("id")
      .returning("name")
      .toSQL()

    expect(q.sql).toContain('RETURNING "id", "name"')
  })
})

// ─── Typed builder surface ────────────────────────────────────────────

describe("MergeBuilder.returning", () => {
  it("returning('id') projects a single column", () => {
    const q = mergeNode(pgDb).whenMatched().update({ name: "renamed" }).returning("id").toSQL()
    expect(q.sql).toMatch(/RETURNING "id"$/)
  })

  it("returning(...multi cols) projects each in declared order", () => {
    const q = mergeNode(pgDb)
      .whenMatched()
      .update({ name: "renamed" })
      .returning("id", "name")
      .toSQL()
    expect(q.sql).toMatch(/RETURNING "id", "name"$/)
  })

  it("returning({ alias: expr }) uses aliased-expr shape", () => {
    const q = mergeNode(pgDb)
      .whenMatched()
      .update({ name: "renamed" })
      .whenNotMatched()
      .insert({ id: 1, name: "new", status: "active" })
      .returning({ action: mergeAction() })
      .toSQL()
    expect(q.sql).toContain('MERGE_ACTION() AS "action"')
  })

  it("returningAll() emits RETURNING *", () => {
    const q = mergeNode(pgDb).whenMatched().update({ name: "renamed" }).returningAll().toSQL()
    expect(q.sql).toContain('RETURNING "users".*')
  })

  it("returning() throws on zero args", () => {
    expect(() => (mergeNode(pgDb).whenMatched().update({ name: "x" }) as any).returning()).toThrow(
      /at least one column or expression/i,
    )
  })

  it("returning({}) throws on empty aliased object", () => {
    expect(() => mergeNode(pgDb).whenMatched().update({ name: "x" }).returning({})).toThrow(
      /at least one aliased expression/i,
    )
  })
})

// ─── MSSQL dialect ────────────────────────────────────────────────────

describe("MergeBuilder.returning — MSSQL OUTPUT", () => {
  it("MSSQL: returning('id') compiles to OUTPUT INSERTED.[id]", () => {
    const q = mergeNode(mssqlDb).whenMatched().update({ name: "renamed" }).returning("id").toSQL()
    expect(q.sql).toMatch(/OUTPUT INSERTED\.\[id\];$/)
  })

  it("MSSQL: returning({ action: mergeActionMssql() }) emits OUTPUT $action AS [action]", () => {
    const q = mergeNode(mssqlDb)
      .whenMatched()
      .update({ name: "renamed" })
      .whenNotMatched()
      .insert({ id: 1, name: "new", status: "active" })
      .returning({ action: mergeActionMssql() })
      .toSQL()
    expect(q.sql).toContain("$action")
    expect(q.sql).toContain("AS [action]")
  })

  it("MSSQL: returningAll() emits OUTPUT INSERTED.*", () => {
    const q = mergeNode(mssqlDb).whenMatched().update({ name: "renamed" }).returningAll().toSQL()
    expect(q.sql).toContain("OUTPUT INSERTED.*")
    expect(q.sql).not.toContain("RETURNING")
  })
})

// ─── PGlite roundtrip ─────────────────────────────────────────────────

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE target_t (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE source_t (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    );
  `)
})

const rtDb = sumak({
  dialect: pgDialect({ version: 17 }),
  schema: defineSchema({
    tables: {
      target_t: {
        id: integer().primaryKey(),
        name: text().notNull(),
        status: text().notNull(),
      },
      source_t: {
        id: integer().primaryKey(),
        name: text().notNull(),
      },
    },
  }),
})

async function serverMajor(): Promise<number> {
  const versionRes = await pg.query<{ server_version: string }>(`SHOW server_version`)
  return parseInt(versionRes.rows[0]?.server_version?.split(".")[0] ?? "0", 10)
}

describe("PGlite roundtrip — MERGE … RETURNING merge_action(), …", () => {
  it("returns one row per affected target row, tagged with the branch action", async () => {
    // PG 17+ introduced RETURNING on MERGE; older servers do not parse it.
    const major = await serverMajor()
    if (major < 17) {
      console.log(`Skipping PGlite roundtrip — server is PG ${major}, need 17+`)
      return
    }

    await pg.exec(`
      INSERT INTO target_t (id, name, status) VALUES
        (1, 'Alice', 'active'),
        (2, 'Bob', 'active');
      INSERT INTO source_t (id, name) VALUES
        (1, 'Alice-renamed'),
        (3, 'Charlie');
    `)

    const q = rtDb
      .mergeInto("target_t")
      .using("source_t", "s", ({ target_t, s }) => target_t.id.eq(s.id))
      .whenMatched()
      .update({ name: "merged" })
      .whenNotMatched()
      .insert({ id: 99, name: "from-not-matched", status: "active" })
      .returning({ action: mergeAction() })
      .toSQL()

    const result = await pg.query<{ action: string }>(q.sql, q.params as any[])
    const actions = result.rows.map((r) => r.action).sort()
    // id=1 matched → UPDATE
    // id=3 from source absent in target → INSERT
    // id=2 untouched (no NOT MATCHED BY SOURCE branch)
    expect(actions).toEqual(["INSERT", "UPDATE"])
  })

  it("returning columns work alongside merge_action()", async () => {
    const major = await serverMajor()
    if (major < 17) {
      console.log(`Skipping PGlite roundtrip — server is PG ${major}, need 17+`)
      return
    }

    await pg.exec(`
      INSERT INTO target_t (id, name, status) VALUES (1, 'Alice', 'active');
      INSERT INTO source_t (id, name) VALUES (1, 'Alice-renamed'), (2, 'Bob');
    `)

    const q = rtDb
      .mergeInto("target_t")
      .using("source_t", "s", ({ target_t, s }) => target_t.id.eq(s.id))
      .whenMatched()
      .update({ name: "merged" })
      .whenNotMatched()
      .insert({ id: 77, name: "new-row", status: "active" })
      .returning(({ target_t }) => ({
        id: target_t.id,
        name: target_t.name,
        action: mergeAction(),
      }))
      .toSQL()

    const { rows } = await pg.query<{ id: number; name: string; action: string }>(
      q.sql,
      q.params as any[],
    )
    const sorted = rows
      .map((r) => ({ id: r.id, name: r.name, action: r.action }))
      .sort((a, b) => a.id - b.id)
    // Two affected rows: target id=1 updated, id=77 inserted.
    expect(sorted).toEqual([
      { id: 1, name: "merged", action: "UPDATE" },
      { id: 77, name: "new-row", action: "INSERT" },
    ])
  })
})
