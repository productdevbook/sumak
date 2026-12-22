import { existsSync } from "node:fs"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { ANSWER, runProject } from "../sql/run-project.ts"
import { SCHEMA_SQL } from "../sql/schema-sql.ts"
import { ensureDist } from "../sql/sql-project.ts"
import type { SqlProjectFixture } from "../sql/sql-project.ts"

// The describing database of these projects is the installed @electric-sql/pglite.

const TIMEOUT = 120_000
const BROKEN = "SELECT id,\n  nmae\nFROM users\n"
const made: SqlProjectFixture[] = []
const project = (...args: Parameters<typeof runProject>) => {
  const fixture = runProject(...args)
  made.push(fixture)
  return fixture
}

beforeAll(ensureDist, 180_000)
afterAll(() => {
  for (const fixture of made) fixture.remove()
})

describe("sumak sql check", () => {
  it(
    "reports the errors tsc reports, at the same places",
    () => {
      const fixture = project({
        "src/broken.sql": BROKEN,
        "src/undeclared.sql": "SELECT 1 AS one WHERE :x IS NULL\n",
      })
      const checked = fixture.sumak("sql", "check")
      expect(checked.status).toBe(1)
      expect(checked.stdout).toBe("")
      const { output } = fixture.tsc("--runExternalCode")
      const lines = checked.stderr.trim().split("\n")
      expect(lines).toHaveLength(3)
      expect(lines[2]).toBe("error: 2 SQL files with an error")
      expect(lines[0]).toMatch(/^src\/broken\.sql:2:3: /)
      expect(lines[1]).toMatch(/^src\/undeclared\.sql:1:24: /)
      for (const line of lines.slice(0, 2)) {
        const [, file, row, column, message] = /^(.*?):(\d+):(\d+): (.*)$/.exec(line)!
        const place = `${file}(${row},${column})`
        const reported = output.split("\n").find((found) => found.startsWith(place))
        expect(reported?.replaceAll(/\\?"/g, ""), place).toContain(message!.replaceAll('"', ""))
      }
    },
    TIMEOUT,
  )

  it(
    "passes, for the config it is given",
    () => {
      const fixture = project()
      fixture.write("tsconfig.sql.json", fixture.read("tsconfig.json"))
      fixture.write("tsconfig.json", "{}")
      const { status, stderr } = fixture.sumak("sql", "check", "--tsconfig", "tsconfig.sql.json")
      expect(stderr).toBe("checked 1 SQL file\n")
      expect(status).toBe(0)
      const other = fixture.sumak("sql", "check")
      expect(other.status).toBe(1)
      expect(other.stderr).toContain("no entry for sumak in contentMappers")
    },
    TIMEOUT,
  )

  it.each([
    [[], "sql needs a subcommand. Expected check, types, build."],
    [["nope"], "Unknown sql subcommand: nope"],
    [["check", "a.sql"], "unexpected argument a.sql"],
    [["build", "--check"], "--check is not a flag of sql build; it is one of sql types"],
  ])(
    "refuses %j",
    (args, message) => {
      const { status, stderr } = project().sumak("sql", ...args)
      expect(status).toBe(1)
      expect(stderr).toContain(message)
    },
    TIMEOUT,
  )
})

describe("sumak sql types", () => {
  it(
    "writes a declaration beside each file, and --check says when one is wrong",
    () => {
      const fixture = project()
      const target = "src/top-spenders.d.sql.ts"
      const missing = fixture.sumak("sql", "types", "--check")
      expect(missing.status).toBe(2)
      expect(missing.stderr).toContain(`${target}: missing`)
      expect(existsSync(join(fixture.root, target))).toBe(false)

      expect(fixture.sumak("sql", "types").status).toBe(0)
      const text = fixture.read(target)
      expect(text).toMatch(/^\/\/ Written by `sumak sql types`\. Do not edit\.\n/)
      expect(text).toContain('typeof import("./app-schema.mjs").schema')
      expect(text.trimEnd()).toMatch(/export default query$/)
      expect(fixture.sumak("sql", "types", "--check").status).toBe(0)

      fixture.write(target, text.replace("spent", "spend"))
      const stale = fixture.sumak("sql", "types", "--check")
      expect(stale.status).toBe(2)
      expect(stale.stderr).toContain(`${target}: stale`)
      expect(fixture.sumak("sql", "types").status).toBe(0)
      expect(fixture.read(target)).toBe(text)
    },
    TIMEOUT,
  )

  it(
    "takes a file for its own when Git gave it the line ends of Windows",
    () => {
      const fixture = project({ "src/gone.sql": "SELECT id FROM users\n" })
      expect(fixture.sumak("sql", "types").status).toBe(0)
      for (const name of ["top-spenders", "gone"]) {
        const path = `src/${name}.d.sql.ts`
        fixture.write(path, fixture.read(path).replaceAll("\n", "\r\n"))
      }
      expect(fixture.sumak("sql", "types", "--check").status).toBe(0)
      fixture.remove("src/gone.sql")
      expect(fixture.sumak("sql", "types").status).toBe(0)
      expect(existsSync(join(fixture.root, "src/gone.d.sql.ts"))).toBe(false)
    },
    TIMEOUT,
  )

  it(
    "removes what it wrote for a file that is gone, and nothing else",
    () => {
      const fixture = project({
        "src/gone.sql": "SELECT id FROM users\n",
        "src/own.d.sql.ts": "declare const text: string\nexport default text\n",
      })
      expect(fixture.sumak("sql", "types").status).toBe(0)
      fixture.remove("src/gone.sql")
      const checked = fixture.sumak("sql", "types", "--check")
      expect(checked.status).toBe(2)
      expect(checked.stderr).toContain("src/gone.d.sql.ts: left over, there is no src/gone.sql")
      expect(fixture.sumak("sql", "types").status).toBe(0)
      expect(fixture.files().filter((file) => file.endsWith(".d.sql.ts"))).toEqual([
        "src/own.d.sql.ts",
        "src/top-spenders.d.sql.ts",
      ])
    },
    TIMEOUT,
  )

  it(
    "leaves alone what it wrote for the files of another config",
    () => {
      const fixture = project({ "src/other/names.sql": "SELECT id, name FROM users\n" })
      expect(fixture.sumak("sql", "types").status).toBe(0)
      const config = JSON.parse(fixture.read("tsconfig.json"))
      fixture.write("tsconfig.one.json", JSON.stringify({ ...config, include: ["src/*"] }))
      const one = ["--tsconfig", "tsconfig.one.json"]
      expect(fixture.sumak("sql", "types", "--check", ...one)).toMatchObject({ status: 0 })
      expect(fixture.sumak("sql", "types", ...one).status).toBe(0)
      expect(fixture.files()).toContain("src/other/names.d.sql.ts")
    },
    TIMEOUT,
  )

  it(
    "writes none for a file with an error, and the others all the same",
    () => {
      const fixture = project({ "src/broken.sql": BROKEN })
      const { status, stderr } = fixture.sumak("sql", "types")
      expect(status).toBe(1)
      expect(stderr).toContain("src/broken.sql:2:3: ")
      expect(existsSync(join(fixture.root, "src/broken.d.sql.ts"))).toBe(false)
      expect(existsSync(join(fixture.root, "src/top-spenders.d.sql.ts"))).toBe(true)
    },
    TIMEOUT,
  )

  it(
    "refuses a schema written in SQL",
    () => {
      const fixture = project({ "src/schema.sql": SCHEMA_SQL }, { schema: "./src/schema.sql" })
      const { status, stderr } = fixture.sumak("sql", "types")
      expect(status).toBe(1)
      expect(stderr).toContain("needs TypeScript 7.1")
    },
    TIMEOUT,
  )
})

describe("sumak sql build", () => {
  const withOutDir = (fixture: SqlProjectFixture) => {
    const config = JSON.parse(fixture.read("tsconfig.json"))
    config.compilerOptions.outDir = "dist"
    config.compilerOptions.rootDir = "src"
    fixture.write("tsconfig.json", JSON.stringify(config))
    return fixture
  }

  it(
    "writes the module of each file where tsc puts what is beside it",
    () => {
      const fixture = withOutDir(project())
      const { status, stderr } = fixture.sumak("sql", "build")
      expect(stderr).toContain("wrote 1 module to ")
      expect(status).toBe(0)
      fixture.write("dist/app-schema.mjs", fixture.read("src/app-schema.mjs"))
      fixture.write(
        "dist/answer.mjs",
        fixture.read("src/answer.mjs").replace("top-spenders.sql", "top-spenders.sql.js"),
      )
      fixture.write("dist/main.mjs", fixture.read("src/main.mjs"))
      const { stdout } = fixture.run("node", ["dist/main.mjs"])
      expect(JSON.parse(stdout)).toEqual(ANSWER)
    },
    TIMEOUT,
  )

  it(
    "writes the module of a schema written in SQL",
    () => {
      const fixture = withOutDir(
        project(
          { "src/schema.sql": SCHEMA_SQL, "src/top-spenders.sql": "SELECT id FROM names" },
          { schema: "./src/schema.sql" },
        ),
      )
      expect(fixture.sumak("sql", "build").status).toBe(0)
      fixture.write(
        "dist/main.mjs",
        `import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"
import schema from "./schema.sql.js"

console.log(sumak({ dialect: pgDialect(), schema }).selectFrom("orders").select("userId").toSQL().sql)
`,
      )
      expect(fixture.run("node", ["dist/main.mjs"]).stdout).toBe(
        'SELECT "user_id" AS "userId" FROM "orders"\n',
      )
    },
    TIMEOUT,
  )

  it(
    "writes nothing when a file has an error or the config no outDir",
    () => {
      const broken = withOutDir(project({ "src/broken.sql": BROKEN }))
      expect(broken.sumak("sql", "build").status).toBe(1)
      expect(existsSync(join(broken.root, "dist"))).toBe(false)
      const { status, stderr } = project().sumak("sql", "build")
      expect(status).toBe(1)
      expect(stderr).toContain("has no outDir")
    },
    TIMEOUT,
  )
})
