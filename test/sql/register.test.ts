import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { ANSWER, runProject } from "./run-project.ts"
import { SCHEMA_SQL } from "./schema-sql.ts"
import { ensureDist } from "./sql-project.ts"
import type { SqlProjectFixture } from "./sql-project.ts"

// The describing database of these projects is the installed @electric-sql/pglite.

const TIMEOUT = 120_000
const made: SqlProjectFixture[] = []
const project = (...args: Parameters<typeof runProject>) => {
  const fixture = runProject(...args)
  made.push(fixture)
  return fixture
}
const run = (fixture: SqlProjectFixture, entry = "src/main.mjs", env = {}) =>
  fixture.run("node", ["--import", "sumak/sql/register", entry], env)

beforeAll(ensureDist, 180_000)
afterAll(() => {
  for (const fixture of made) fixture.remove()
})

describe("node --import sumak/sql/register", () => {
  it(
    "runs a .sql import and writes nothing",
    () => {
      const fixture = project()
      const before = fixture.files()
      const { status, stdout, stderr } = run(fixture)
      expect(stderr).toBe("")
      expect(JSON.parse(stdout)).toEqual(ANSWER)
      expect(status).toBe(0)
      expect(fixture.files()).toEqual(before)
    },
    TIMEOUT,
  )

  it(
    "reads the config SUMAK_TSCONFIG names",
    () => {
      const fixture = project()
      fixture.write("tsconfig.sql.json", fixture.read("tsconfig.json"))
      fixture.write("tsconfig.json", "{}")
      const { status } = run(fixture, "src/main.mjs", { SUMAK_TSCONFIG: "tsconfig.sql.json" })
      expect(status).toBe(0)
      const wrong = run(fixture)
      expect(wrong.status).not.toBe(0)
      expect(wrong.stderr).toContain("no entry for sumak in contentMappers")
    },
    TIMEOUT,
  )

  it(
    "fails with the place of a wrong statement",
    () => {
      const { status, stderr } = run(
        project({ "src/top-spenders.sql": "SELECT id,\n  nmae\nFROM users\n" }),
      )
      expect(status).not.toBe(0)
      expect(stderr).toContain('src/top-spenders.sql:2:3: column "nmae" does not exist')
    },
    TIMEOUT,
  )

  it(
    "leaves the .sql file of an installed package to the runtime",
    () => {
      const fixture = project({
        "node_modules/pkg/package.json": '{ "name": "pkg", "version": "1.0.0" }',
        "node_modules/pkg/q.sql": "SELECT nothing FROM here\n",
        "src/main.mjs": 'import "pkg/q.sql"\n',
      })
      const { status, stderr } = run(fixture)
      expect(status).not.toBe(0)
      expect(stderr).toContain("ERR_UNKNOWN_FILE_EXTENSION")
    },
    TIMEOUT,
  )

  it(
    "refuses an instance whose schema lacks a column the file was checked with",
    () => {
      const { status, stderr } = run(
        project({
          "src/main.mjs": `import { defineSchema, serial } from "sumak"
import { answer } from "./answer.mjs"

const schema = defineSchema({ tables: { users: { id: serial().primaryKey() } } })
await answer(schema, { active: true, since: 1 })
`,
        }),
      )
      expect(status).not.toBe(0)
      expect(stderr).toContain("InvalidConfigError")
    },
    TIMEOUT,
  )

  it(
    "gives a schema written in SQL every export its module has",
    () => {
      const fixture = project(
        {
          "src/schema.sql": SCHEMA_SQL,
          "src/names.sql": "SELECT full_name FROM users WHERE id = :id",
          "src/main.mjs": `import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import names from "./names.sql"
import schema, { schema as named } from "./schema.sql"

const db = sumak({ dialect: pgDialect(), schema })
console.log(JSON.stringify([
  schema === named,
  names(db, { id: 1 }).toSQL(),
  db.selectFrom("orders").select("userId").toSQL().sql,
]))
`,
        },
        { schema: "./src/schema.sql" },
      )
      const { status, stdout, stderr } = run(fixture)
      expect(stderr).toBe("")
      expect(status).toBe(0)
      expect(JSON.parse(stdout)).toEqual([
        true,
        expect.objectContaining({
          sql: "SELECT full_name FROM users WHERE id = $1",
          params: [1],
        }),
        'SELECT "user_id" AS "userId" FROM "orders"',
      ])
    },
    TIMEOUT,
  )
})
