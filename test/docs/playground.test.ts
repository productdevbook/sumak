import { existsSync, readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

import { evaluate, printParams } from "../../docs/.vitepress/playground/evaluate.ts"
import { FRAME, readResult } from "../../docs/.vitepress/playground/sandbox.ts"
import {
  decodeState,
  DEFAULT_STATE,
  DIALECTS,
  encodeState,
} from "../../docs/.vitepress/playground/state.ts"
import type { DialectId, PlaygroundState } from "../../docs/.vitepress/playground/state.ts"
import * as sumak from "../../src/index.ts"
import * as mssql from "../../src/mssql.ts"
import * as mysql from "../../src/mysql.ts"
import * as pg from "../../src/pg.ts"
import * as sqlite from "../../src/sqlite.ts"

const modules = {
  sumak,
  "sumak/pg": pg,
  "sumak/mysql": mysql,
  "sumak/sqlite": sqlite,
  "sumak/mssql": mssql,
}

/** The imports and exports of the default editors as CommonJS; the page has TypeScript for this. */
const commonJs = (code: string): string =>
  code
    .replaceAll(/^import (\{.*\}) from ("[^"]+")$/gm, "const $1 = require($2)")
    .replaceAll(/^export const (\w+)/gm, "exports.$1")

const run = (query: string, dialect: DialectId = "pg", schema = DEFAULT_STATE.schema) =>
  evaluate({ schema: commonJs(schema), query: commonJs(query), dialect }, modules)

const readme = readFileSync("README.md", "utf8")
const [, shown] = /^## See the SQL$[\s\S]*?^```ts\n([\s\S]*?)^```$/m.exec(readme)!
const expected = [...shown!.matchAll(/^\/\/ ([\w ]+): (.*)\n\/\/ params: (.*)$/gm)].map((m) => ({
  label: m[1]!,
  sql: m[2]!,
  params: m[3]!,
}))

describe("the first state of the playground", () => {
  it("is the select and the schema of the README", () => {
    expect(DEFAULT_STATE.query).toBe(shown!.replaceAll(/^\/\/.*\n/gm, ""))
    const table = /^ +tables: .*$/m.exec(DEFAULT_STATE.schema)![0]
    const [, quickstart] = /^```ts quickstart\n([\s\S]*?)^```$/m.exec(readme)!
    expect(quickstart).toContain(table)
  })

  it("prints what the comments of the README say", () => {
    expect(expected.map((e) => e.label)).toEqual(["SQLite", "PostgreSQL", "MySQL", "SQL Server"])
    for (const { label, sql, params } of expected) {
      const id = (Object.keys(DIALECTS) as DialectId[]).find((key) => DIALECTS[key].label === label)
      expect(run(DEFAULT_STATE.query, id)).toEqual({ ok: true, sql, params })
    }
  })
})

describe("the URL fragment", () => {
  it.each(Object.keys(DIALECTS) as DialectId[])(
    "gives back the state it was made from: %s",
    (id) => {
      const state: PlaygroundState = {
        schema: "// 100% & #1 + ü 🙂\n",
        query: 'sql`a = ${"=&?"}`\n\n  // end',
        dialect: id,
      }
      const fragment = encodeState(state)
      expect(fragment).toMatch(/^[\w.*+%=&-]+$/)
      expect(decodeState(`#${fragment}`)).toEqual(state)
    },
  )

  it("keeps an empty editor and fills in what is missing", () => {
    expect(decodeState("#query=")).toEqual({ ...DEFAULT_STATE, query: "" })
    expect(decodeState("#dialect=mssql")).toEqual({ ...DEFAULT_STATE, dialect: "mssql" })
    expect(decodeState("#dialect=toString")).toEqual(DEFAULT_STATE)
  })

  it("is not a state when it names a heading or is not there", () => {
    for (const hash of ["", "#", "#VPContent"]) expect(decodeState(hash)).toBeUndefined()
  })
})

describe("evaluate", () => {
  it("prints MariaDB with its flavor", () => {
    const insert = 'db.insertInto("users").values({ name: "Ada" }).returning("id").toSQL()'
    expect(run(insert, "mariadb")).toEqual({
      ok: true,
      sql: "INSERT INTO `users` (`name`) VALUES (?) RETURNING `id`",
      params: '["Ada"]',
    })
    expect(run(insert, "mysql")).toMatchObject({ ok: false })
  })

  it("prints a query without .toSQL() and the last of several statements", () => {
    const query = 'const a = db.selectFrom("users")\na.select("id").toSQL()\na.select("name")'
    expect(run(query)).toEqual({ ok: true, sql: 'SELECT "name" FROM "users"', params: "[]" })
  })

  it("prints an exported query and lets the query import sumak and the schema", () => {
    const query = [
      'import { count } from "sumak/pg"',
      'import { sumak } from "sumak"',
      'import { pgDialect } from "sumak/pg"',
      'import { schema } from "./schema"',
      "const own = sumak({ dialect: pgDialect(), schema })",
      'export const query = own.selectFrom("users").select({ total: count() }).toSQL()',
    ].join("\n")
    expect(run(query)).toEqual({
      ok: true,
      sql: 'SELECT COUNT(*) AS "total" FROM "users"',
      params: "[]",
    })
  })

  it("says what is wrong with the code", () => {
    const error = (query: string, schema?: string) => {
      const result = run(query, "pg", schema)
      return result.ok ? undefined : result.error
    }
    expect(error("const a = 1")).toContain("The last statement must be a query")
    expect(error('"SELECT 1"')).toContain("The last statement must be a query")
    expect(error('import { x } from "pg"')).toContain('The playground has no module "pg"')
    expect(error("db.")).toContain("SyntaxError")
    expect(error("throw null")).toBe("Threw null")
    expect(error(DEFAULT_STATE.query, "const schema = {}")).toContain("must be exported")
  })

  it("does not give the schema a db", () => {
    const schema = "exports.schema = db.schema"
    expect(run(DEFAULT_STATE.query, "pg", schema)).toMatchObject({ ok: false })
  })

  it("prints the parameters JSON has no form for", () => {
    const date = new Date("2026-01-02T03:04:05Z")
    expect(printParams([18, "a", null, true, 10n, new Uint8Array([1, 2]), date])).toBe(
      '[18,"a",null,true,10n,Uint8Array [1,2],"2026-01-02T03:04:05.000Z"]',
    )
  })
})

describe("the sandbox", () => {
  it("has a policy that allows no request", () => {
    const [, policy] = /content="([^"]*)"/.exec(FRAME)!
    expect(policy!.split("; ")).toEqual([
      "default-src 'none'",
      "script-src 'unsafe-inline' 'unsafe-eval' blob:",
      "worker-src blob:",
    ])
  })

  it("answers with text only, whatever the code sent", () => {
    expect(readResult({ ok: true, sql: "SELECT 1", params: "[]", more: 1 })).toEqual({
      ok: true,
      sql: "SELECT 1",
      params: "[]",
    })
    expect(readResult({ ok: false, error: "x" })).toEqual({ ok: false, error: "x" })
    for (const data of [undefined, null, 1, "x", { ok: true, sql: {} }, { error: {} }])
      expect(readResult(data)).toEqual({ ok: false, error: "The sandbox gave no result." })
  })
})

describe("the workflows", () => {
  interface Step {
    run?: string
    "working-directory"?: string
  }
  const steps = (path: string, job: string): Step[] =>
    (parse(readFileSync(path, "utf8")) as { jobs: Record<string, { steps: Step[] }> }).jobs[job]!
      .steps
  const at = (all: Step[], command: string, directory?: string): number =>
    all.findIndex((s) => s["working-directory"] === directory && s.run?.includes(command))

  it.each([
    [".github/workflows/ci.yml", "docs"],
    [".github/workflows/pages.yml", "build"],
  ])("build sumak before the site: %s", (path, job) => {
    const all = steps(path, job)
    const sumakBuild = at(all, "bun run build")
    expect(sumakBuild).toBeGreaterThan(-1)
    expect(at(all, "bun run build", "docs")).toBeGreaterThan(sumakBuild)
  })

  it("run the browser test on the built site", () => {
    const all = steps(".github/workflows/ci.yml", "docs")
    const test = at(all, "bun run test", "docs")
    expect(test).toBeGreaterThan(at(all, "playwright install --with-deps chromium", "docs"))
    expect(at(all, "playwright install --with-deps chromium", "docs")).toBeGreaterThan(-1)
    expect(test).toBeGreaterThan(at(all, "bun run build", "docs"))
    expect(existsSync("docs/test/playground.spec.ts")).toBe(true)
  })
})
