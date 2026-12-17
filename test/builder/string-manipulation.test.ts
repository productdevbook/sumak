import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { column, val } from "../../src/query/expression.ts"
import { ltrim, overlay, position, replace, reverse, rtrim } from "../../src/query/functions.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    posts: {
      id: serial().primaryKey(),
      title: text().notNull(),
      body: text().notNull(),
      email: text().notNull(),
      phone: text().notNull(),
    },
  },
})

const body = column<string>("body")
const email = column<string>("email")
const phone = column<string>("phone")
const title = column<string>("title")

// ─── replace ────────────────────────────────────────────────────────────

describe("replace — three-arg substring replace", () => {
  it("PG emits REPLACE(haystack, needle, repl) with inline literals", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ cleaned: replace(body, val("foo"), val("bar")) })
      .toSQL()
    expect(q.sql).toContain(`REPLACE("body", $1, $2)`)
    // val() binds its value, so the needle and replacement are parameters.
    expect(q.params).toEqual(["foo", "bar"])
    expect(q.sql).toContain('AS "cleaned"')
  })

  it("MySQL emits REPLACE with backtick identifiers", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: replace(body, val("a"), val("b")) })
      .toSQL()
    expect(q.sql).toContain("REPLACE(`body`, ?, ?)")
  })

  it("SQLite emits REPLACE", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: replace(body, val("a"), val("b")) })
      .toSQL()
    expect(q.sql).toContain(`REPLACE("body", ?, ?)`)
  })

  it("MSSQL emits REPLACE with square-bracket identifiers", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: replace(body, val("a"), val("b")) })
      .toSQL()
    expect(q.sql).toContain("REPLACE([body], @p0, @p1)")
  })

  it("uppercases REPLACE (STANDARD_FUNCTIONS path)", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: replace(title, val("x"), val("y")) })
      .toSQL()
    expect(q.sql).toMatch(/\bREPLACE\(/)
    expect(q.sql).not.toMatch(/\breplace\(/)
  })

  it("escapes single quotes inside the needle/replacement", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: replace(body, val("a'b"), val("c'd")) })
      .toSQL()
    // Values travel as parameters, so no quote ever reaches the SQL text.
    expect(q.sql).toContain('REPLACE("body", $1, $2)')
    expect(q.params).toEqual(["a'b", "c'd"])
  })

  it("nests under a WHERE predicate via eq", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const cleaned = replace(body, val("\r\n"), val("\n"))
    const q = db
      .selectFrom("posts")
      .selectAll()
      .where(() => cleaned.eq(val("ok")))
      .toSQL()
    expect(q.sql).toContain("REPLACE(")
    expect(q.sql).toContain("WHERE")
  })
})

// ─── position ───────────────────────────────────────────────────────────

describe("position — find 1-based index of needle in haystack", () => {
  it("PG emits POSITION(needle IN haystack) with the IN keyword", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ at: position(val("@"), email) })
      .toSQL()
    expect(q.sql).toContain(`POSITION($1 IN "email")`)
    expect(q.sql).not.toContain(`POSITION($1, "email")`)
    expect(q.params).toEqual(["@"])
    expect(q.sql).toContain('AS "at"')
  })

  it("MySQL emits POSITION(needle IN haystack) with backtick identifiers", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ at: position(val("@"), email) })
      .toSQL()
    expect(q.sql).toContain("POSITION(? IN `email`)")
  })

  it("SQLite rewrites POSITION to INSTR(haystack, needle)", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ at: position(val("@"), email) })
      .toSQL()
    expect(q.sql).toContain(`INSTR("email", ?)`)
    expect(q.sql).not.toContain("POSITION(")
  })

  it("MSSQL rewrites POSITION → CHARINDEX(needle, haystack) with comma args", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ at: position(val("@"), email) })
      .toSQL()
    expect(q.sql).toContain("CHARINDEX(@p0, [email])")
    expect(q.sql).not.toContain("POSITION(")
  })

  it("PG composes into a WHERE predicate via gt (Expression<number>)", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const at = position(val("@"), email)
    const q = db
      .selectFrom("posts")
      .selectAll()
      .where(() => at.gt(val(0)))
      .toSQL()
    expect(q.sql).toContain("POSITION(")
    expect(q.sql).toContain("> $2")
  })

  it("MSSQL CHARINDEX likewise composes into a WHERE", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const at = position(val("@"), email)
    const q = db
      .selectFrom("posts")
      .selectAll()
      .where(() => at.gt(val(0)))
      .toSQL()
    expect(q.sql).toContain("CHARINDEX(@p0, [email])")
    expect(q.sql).toContain("> @p1")
  })

  it("position accepts column-only haystack (no literal)", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    // The needle here is itself a column expression — POSITION accepts
    // any string-typed expression.
    const q = db
      .selectFrom("posts")
      .select({ at: position(title, body) })
      .toSQL()
    expect(q.sql).toContain(`POSITION("title" IN "body")`)
  })
})

// ─── overlay ────────────────────────────────────────────────────────────

describe("overlay — replace count chars of target starting at from", () => {
  it("PG emits OVERLAY(target PLACING repl FROM from FOR count)", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ masked: overlay(phone, val("***"), 4, 3) })
      .toSQL()
    expect(q.sql).toContain(`OVERLAY("phone" PLACING $1 FROM 4 FOR 3)`)
    expect(q.sql).toContain('AS "masked"')
  })

  it("PG omits FOR when count is undefined", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: overlay(phone, val("X"), 1) })
      .toSQL()
    expect(q.sql).toContain(`OVERLAY("phone" PLACING $1 FROM 1)`)
    expect(q.sql).not.toContain("FOR")
  })

  it("MySQL throws — it has no OVERLAY", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: overlay(phone, val("***"), 4, 3) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("MSSQL throws — STUFF returns NULL past the end, so it is not an equivalent", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: overlay(phone, val("***"), 4, 3) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite throws — no native OVERLAY function", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: overlay(phone, val("***"), 4, 3) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("inlines from and count as integer literals (not parameters)", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: overlay(phone, val("xy"), 7, 2) })
      .toSQL()
    // Both from + count are inlined as bare integers; only the replacement text is bound.
    expect(q.params).toEqual(["xy"])
    expect(q.sql).toContain("FROM 7 FOR 2")
  })
})

// ─── ltrim / rtrim ──────────────────────────────────────────────────────

describe("ltrim / rtrim — strip leading / trailing characters", () => {
  it("ltrim 1-arg form emits LTRIM(expr) on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: ltrim(title) })
      .toSQL()
    expect(q.sql).toContain(`LTRIM("title")`)
  })

  it("ltrim 1-arg form emits LTRIM(expr) on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: ltrim(title) })
      .toSQL()
    expect(q.sql).toContain("LTRIM(`title`)")
  })

  it("ltrim 1-arg form emits LTRIM(expr) on SQLite", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: ltrim(title) })
      .toSQL()
    expect(q.sql).toContain(`LTRIM("title")`)
  })

  it("ltrim 1-arg form emits LTRIM(expr) on MSSQL", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: ltrim(title) })
      .toSQL()
    expect(q.sql).toContain("LTRIM([title])")
  })

  it("ltrim 2-arg form emits LTRIM(expr, chars)", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: ltrim(title, val("0 ")) })
      .toSQL()
    expect(q.sql).toContain(`LTRIM("title", $1)`)
  })

  it("rtrim 1-arg form emits RTRIM(expr) on PG", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: rtrim(title) })
      .toSQL()
    expect(q.sql).toContain(`RTRIM("title")`)
  })

  it("rtrim 1-arg form emits RTRIM(expr) on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: rtrim(title) })
      .toSQL()
    expect(q.sql).toContain("RTRIM(`title`)")
  })

  it("rtrim 1-arg form emits RTRIM(expr) on SQLite", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: rtrim(title) })
      .toSQL()
    expect(q.sql).toContain(`RTRIM("title")`)
  })

  it("rtrim 1-arg form emits RTRIM(expr) on MSSQL", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: rtrim(title) })
      .toSQL()
    expect(q.sql).toContain("RTRIM([title])")
  })

  it("rtrim 2-arg form emits RTRIM(expr, chars)", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: rtrim(title, val(" \t")) })
      .toSQL()
    expect(q.sql).toContain('RTRIM("title", ?)')
    expect(q.params).toEqual([" \t"])
  })

  it("rtrim 2-arg form throws on MySQL, whose RTRIM takes one argument", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: rtrim(title, val(" \t")) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("ltrim/rtrim compose with other expressions via eq", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .selectAll()
      .where(() => ltrim(title).eq(val("hello")))
      .toSQL()
    expect(q.sql).toContain(`LTRIM("title")`)
    expect(q.sql).toContain("WHERE")
  })
})

// ─── reverse ────────────────────────────────────────────────────────────

describe("reverse — character order flip", () => {
  it("PG emits REVERSE(expr)", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: reverse(title) })
      .toSQL()
    expect(q.sql).toContain(`REVERSE("title")`)
  })

  it("MySQL emits REVERSE(expr)", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: reverse(title) })
      .toSQL()
    expect(q.sql).toContain("REVERSE(`title`)")
  })

  it("SQLite throws — it has no REVERSE", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    expect(() =>
      db
        .selectFrom("posts")
        .select({ x: reverse(title) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("MSSQL emits REVERSE(expr)", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .selectFrom("posts")
      .select({ x: reverse(title) })
      .toSQL()
    expect(q.sql).toContain("REVERSE([title])")
  })
})

// ─── Composition ────────────────────────────────────────────────────────

describe("string-manipulation builders compose with other builder pieces", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("replace can be used as an output column alongside col refs", () => {
    const q = db
      .selectFrom("posts")
      .select("title")
      .select({ scrubbed: replace(body, val("a"), val("b")) })
      .toSQL()
    expect(q.sql).toContain('"title"')
    expect(q.sql).toContain("REPLACE(")
  })

  it("position result usable in arithmetic (Expression<number>) via gte", () => {
    const at = position(val("."), email)
    const q = db
      .selectFrom("posts")
      .selectAll()
      .where(() => at.gte(val(1)))
      .toSQL()
    expect(q.sql).toContain("POSITION(")
    expect(q.sql).toContain(">= $2")
  })

  it("overlay output column alongside col refs", () => {
    const q = db
      .selectFrom("posts")
      .select("title")
      .select({ masked: overlay(phone, val("***"), 4, 3) })
      .toSQL()
    expect(q.sql).toContain('"title"')
    expect(q.sql).toContain("OVERLAY(")
  })

  it("nested: reverse(replace(...))", () => {
    const q = db
      .selectFrom("posts")
      .select({ x: reverse(replace(body, val("a"), val("b"))) })
      .toSQL()
    expect(q.sql).toContain("REVERSE(REPLACE(")
  })
})
