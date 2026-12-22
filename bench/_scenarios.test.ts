import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { appSource, CLIENTS, DIALECTS, isAppQuery } from "./src/apps.ts"
import { cases } from "./src/cases.ts"
import type { Library } from "./src/cases.ts"
import { freshScenarios } from "./src/fresh.ts"
import { PREPARED_ARGS, preparedScenarios } from "./src/prepared.ts"
import { expectedRows, rowsScenarios } from "./src/rows.ts"
import { scenarios } from "./src/scenarios.ts"

/**
 * Smoke test — verifies every scenario in scenarios.ts produces valid
 * SQL across sumak / drizzle / kysely. Catches the class of bug where
 * a builder call silently no-ops (e.g. extra args ignored at runtime,
 * which is exactly what happened to the original `.where("col", "=",
 * val)` scenarios — the bench was measuring sumak doing less work than
 * the competitors).
 *
 * All three have to send the same values and to print the same clauses the same number of times:
 * a library that is asked for less, or for more, is measured on another statement. The snapshot of
 * the full SQL shows the rest, such as drizzle's column list where the others print `*`.
 *
 * Run with: bunx vitest run bench/_scenarios.test.ts
 */
const LIBRARIES: readonly Library[] = ["sumak", "kysely", "drizzle"]

const CLAUSES =
  /\b(?:select|from|where|join|group by|having|union|with|returning|on conflict|limit|offset|exists|distinct|values|set|when|over|within group)\b/g

const clauses = (sql: string) =>
  Object.entries(Object.groupBy(sql.toLowerCase().match(CLAUSES) ?? [], (clause) => clause))
    .map(([clause, found]) => `${clause} ${found!.length}`)
    .toSorted()

const sent = (params: readonly unknown[]) =>
  params.map((value) => (value instanceof Date ? value.toISOString() : value))

describe("bench scenarios produce equivalent SQL", () => {
  for (const sc of scenarios) {
    describe(sc.name, () => {
      it("all three libraries compile to non-empty SQL", () => {
        const s = sc.sumak()
        const k = sc.kysely()
        const d = sc.drizzle()
        expect(s.sql.length, "sumak SQL is non-empty").toBeGreaterThan(0)
        expect(k.sql.length, "kysely SQL is non-empty").toBeGreaterThan(0)
        expect(d.sql.length, "drizzle SQL is non-empty").toBeGreaterThan(0)
      })

      // WHERE-bearing scenarios need to carry their WHERE through — the
      // original silent-no-op bug surfaced as zero params on sumak when
      // every competitor had the predicate parameterized. We only check
      // sumak ≥ 1 param against kysely ≥ 1 param.
      if (sc.name.includes("where") || sc.name === "update-where" || sc.name === "delete-where") {
        it("the WHERE-bearing scenario actually emits parameters", () => {
          const s = sc.sumak()
          const k = sc.kysely()
          if (k.params.length === 0) return
          expect(s.params.length, `sumak ${sc.name} dropped its WHERE clause`).toBeGreaterThan(0)
        })
      }

      it("all three send the same values and print the same clauses", () => {
        const { sql, params } = sc.sumak()
        for (const other of [sc.kysely(), sc.drizzle()]) {
          expect(sent(other.params)).toEqual(sent(params))
          expect(clauses(other.sql)).toEqual(clauses(sql))
        }
      })

      it("snapshot of generated SQL", () => {
        const s = sc.sumak()
        const k = sc.kysely()
        const d = sc.drizzle()
        expect({ sumak: s, kysely: k, drizzle: d }).toMatchSnapshot()
      })
    })
  }
})

describe("the statements no library has seen", () => {
  it.each(freshScenarios)("$name: the three print the same clauses and values", (scenario) => {
    const { sql, params } = scenario.sumak(1)
    for (const other of [scenario.kysely(1), scenario.drizzle(1)]) {
      expect(sent(other.params)).toEqual(sent(params))
      expect(clauses(other.sql)).toEqual(clauses(sql))
    }
  })

  it("have another text in every call", () => {
    for (const { name, make } of cases.filter(({ group }) => group === "fresh")) {
      for (const library of LIBRARIES) {
        const run = make[library]() as () => { readonly sql: string }
        const texts = Array.from({ length: 20 }, () => run().sql)
        expect(new Set(texts).size, `${library}, ${name}`).toBe(texts.length)
      }
    }
  })
})

describe("the statements compiled once", () => {
  it.each(preparedScenarios)("$name: the values of the call are in each", (scenario) => {
    const { sql, params } = scenario.sumak()(PREPARED_ARGS)
    expect(params.length).toBeGreaterThan(0)
    for (const make of [scenario.kysely, scenario.drizzle]) {
      const other = make()(PREPARED_ARGS)
      expect(sent(other.params)).toEqual(sent(params))
      expect(clauses(other.sql)).toEqual(clauses(sql))
    }
  })

  it.each(preparedScenarios)("$name: another call has other values", (scenario) => {
    for (const make of [scenario.sumak, scenario.kysely, scenario.drizzle]) {
      const call = make()
      expect(call({ ...PREPARED_ARGS, id: 2 }).params).toContain(2)
      expect(call({ ...PREPARED_ARGS, id: 3 }).params).toContain(3)
    }
  })
})

describe("the calls that return rows", () => {
  it.each(rowsScenarios)("$name: every library returns the same values", async (scenario) => {
    const expected = expectedRows(scenario.rows)
    for (const library of LIBRARIES) {
      const run = scenario[library]()
      expect(await run(), library).toEqual(expected)
      expect(await run(), `${library}, second call`).toEqual(expected)
    }
  })
})

describe("the list of cases", () => {
  it("has every scenario once, for each library", () => {
    const names = cases.map(({ name }) => name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toHaveLength(
      scenarios.length + freshScenarios.length + preparedScenarios.length + rowsScenarios.length,
    )
    for (const { make } of cases) expect(Object.keys(make).toSorted()).toEqual(LIBRARIES.toSorted())
  })

  it("the notes name a scenario that is there, and every raw template has one", () => {
    const noted = cases.filter(({ note }) => note !== undefined).map(({ name }) => name)
    const source = readFileSync("bench/src/scenarios.ts", "utf8")
    const raw = scenarios
      .map(({ name }) => name)
      .filter((name) => {
        const from = source.indexOf(`name: "${name}"`)
        const to = source.indexOf("\n    name: ", from + 1)
        const body = source.slice(from, to === -1 ? undefined : to)
        return /drizzleSql(?:<\w+>)?`(?!\$\{inner\}`)|kSql<\w+>`/.test(body)
      })
    expect(noted.toSorted()).toEqual(raw.toSorted())
  })
})

describe("the minimal apps", () => {
  it.each(DIALECTS)("%s: each library opens the client through its own adapter", (dialect) => {
    for (const library of LIBRARIES) {
      const source = appSource(library, dialect, "/sumak")
      expect(source, library).toContain("export const first = (client) =>")
      expect(source, library).toMatch(/\bclient\b[^]*\bclient\b/)
    }
    expect(appSource("sumak", dialect, "/sumak")).toContain(`"/sumak/dist/${dialect}.mjs"`)
  })

  it.each(DIALECTS)("%s: no library makes the client itself", (dialect) => {
    for (const library of LIBRARIES) {
      const source = appSource(library, dialect, "/sumak")
      const imported = [...source.matchAll(/from "([^"]+)"/g)].map(([, name]) => name!)
      expect(imported.length, library).toBeGreaterThan(0)
      expect(
        imported.filter((name) => CLIENTS.includes(name.split("/")[0]!)),
        library,
      ).toEqual([])
    }
  })

  it("print the same select, whatever quotes and placeholders it has", () => {
    for (const sql of [
      'SELECT "id", "name" FROM "users" WHERE ("id" = $1)',
      "select `id`, `name` from `users` where `users`.`id` = ?",
      "select [id], [name] from [users] where [users].[id] = @par0",
    ])
      expect(isAppQuery({ sql, params: [1] }), sql).toBe(true)
    const sql = 'select "id", "name" from "users" where "id" = $1'
    expect(isAppQuery({ sql, params: [] })).toBe(false)
    expect(isAppQuery({ sql, params: [2] })).toBe(false)
    expect(isAppQuery({ sql: 'select "id", "name" from "users"', params: [1] })).toBe(false)
    expect(isAppQuery({ sql: 'select * from "users" where "id" = $1', params: [1] })).toBe(false)
  })
})
