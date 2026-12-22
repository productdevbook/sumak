import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { SCHEMA_SQL } from "./schema-sql.ts"
import { BASE, ensureDist, eventually, LanguageServer, SqlProjectFixture } from "./sql-project.ts"

// The describing database of these projects is the installed @electric-sql/pglite.

const TIMEOUT = 120_000
const made: SqlProjectFixture[] = []

function project(files: Record<string, string> = {}, options?: unknown): SqlProjectFixture {
  const fixture = new SqlProjectFixture(files, options)
  made.push(fixture)
  return fixture
}

beforeAll(ensureDist, 180_000)
afterAll(() => {
  for (const fixture of made) fixture.remove()
})

describe("tsc --runExternalCode", () => {
  it(
    "types every .sql import and writes nothing",
    () => {
      const fixture = project()
      const before = fixture.files()
      expect(fixture.tsc("--runExternalCode")).toEqual({ status: 0, output: "" })
      expect(fixture.files()).toEqual(before)
    },
    TIMEOUT,
  )

  it(
    "reports what a caller and a SQL file get wrong, side by side",
    () => {
      const { status, output } = project({
        "src/bad.ts": `import { db } from "./db.js"
import spenders from "./top-spenders.sql"

export const a = spenders(db, { active: "yes", since: 10 })
export const b = spenders(db, { active: true })
export const c = a.first().then((row) => row?.spnt)
`,
        "src/broken.sql": "-- A typing error.\nSELECT id,\n  nmae\nFROM users\n",
        "src/undeclared.sql": "SELECT 1 AS one WHERE :x IS NULL\n",
      }).tsc("--runExternalCode")
      expect(status).not.toBe(0)
      expect(output).toMatch(/src\/bad\.ts\(4,\d+\): error TS2322: Type 'string'/)
      expect(output).toMatch(/src\/bad\.ts\(5,\d+\): error TS2741: Property 'since' is missing/)
      expect(output).toMatch(/src\/bad\.ts\(6,\d+\): error TS2551: Property 'spnt'/)
      expect(output).toMatch(/src\/broken\.sql\(3,3\): error TS2322: .*column nmae does not exist/)
      expect(output).toMatch(
        /src\/undeclared\.sql\(1,24\): error TS2322: .*cannot tell the type of :x; declare it: -- @param x type/,
      )
    },
    TIMEOUT,
  )

  it(
    "reports a wrong option on the tsconfig",
    () => {
      const missing = project({}, { schema: "./src/none.ts" }).tsc("--runExternalCode")
      expect(missing.status).not.toBe(0)
      expect(missing.output).toContain("none.ts")
      const unknown = project({}, { schema: "./src/schema.ts", shcema: 1 }).tsc("--runExternalCode")
      expect(unknown.status).not.toBe(0)
      expect(unknown.output).toContain("unknown option shcema")
    },
    TIMEOUT,
  )

  it(
    "asks for the flag",
    () => {
      const { status, output } = project().tsc()
      expect(status).not.toBe(0)
      expect(output).toContain("TS18068")
    },
    TIMEOUT,
  )
})

describe("a schema written in SQL", () => {
  const DB = `import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import schema from "./schema.sql"

export const db = sumak({ dialect: pgDialect(), schema })
`
  const NAMES = {
    "src/schema.sql": SCHEMA_SQL,
    "src/db.ts": DB,
    "src/schema.ts": "export {}\n",
    "src/report.ts": "export {}\n",
    "src/top-spenders.sql": "SELECT u.id, u.full_name, u.mood FROM users u WHERE u.id = :id\n",
  }
  const OPTIONS = { schema: "./src/schema.sql" }

  it(
    "has the types of the module sumak introspect writes, with no file written",
    () => {
      const fixture = project(
        {
          ...NAMES,
          "src/use.ts": `import { db } from "./db.js"
import people from "./top-spenders.sql"

export const rows: Promise<
  { id: number; full_name: string; mood: "calm" | "loud" | null }[]
> = people(db, { id: 1 }).many()
export const built: Promise<{ userId: number; total: number }[]> = db
  .selectFrom("orders")
  .select("userId", "total")
  .many()
`,
          "src/wrong.ts": `import { db } from "./db.js"

export const none = db.selectFrom("nothing")
`,
        },
        OPTIONS,
      )
      const before = fixture.files()
      const { output } = fixture.tsc("--runExternalCode")
      const errors = output.split("\n").filter((line) => line.includes("error TS"))
      expect(errors).toEqual([expect.stringMatching(/^src\/wrong\.ts\(3,/)])
      expect(fixture.files()).toEqual(before)
    },
    TIMEOUT,
  )

  it(
    "reports what PostgreSQL refuses on the option",
    () => {
      const { status, output } = project(
        { ...NAMES, "src/schema.sql": "CREATE TABLE a (\n  id intger\n)" },
        OPTIONS,
      ).tsc("--runExternalCode")
      expect(status).not.toBe(0)
      expect(output).toMatch(/schema\.sql:2:6: type .*intger.* does not exist/)
      expect(output).not.toContain("src/db.ts")
    },
    TIMEOUT,
  )
})

const WITHOUT_YEAR = BASE["src/people.ts"]!.replace("    year: integer().notNull(),\n", "")
const YEAR_ERROR = "column o.year does not exist"

describe("a change in a module the schema imports", () => {
  it(
    "checks the SQL files again in tsc --watch",
    async () => {
      const fixture = project()
      const child = fixture.spawn(
        "-p",
        ".",
        "--runExternalCode",
        "--watch",
        "--preserveWatchOutput",
      )
      let output = ""
      child.stdout.on("data", (chunk: Uint8Array) => {
        output += new TextDecoder().decode(chunk)
      })
      const says = (text: string) =>
        eventually(
          () => (output.includes(text) ? true : undefined),
          () => output,
        )
      try {
        await says("Found 0 errors")
        output = ""
        fixture.write("src/people.ts", WITHOUT_YEAR)
        await says(YEAR_ERROR)
        await says("Found 1 error")
        output = ""
        fixture.write("src/people.ts", BASE["src/people.ts"]!)
        await says("Found 0 errors")
      } finally {
        child.kill()
      }
    },
    TIMEOUT,
  )

  it(
    "checks the SQL files again in tsc --lsp",
    async () => {
      const fixture = project()
      const server = new LanguageServer(fixture)
      const file = "src/top-spenders.sql"
      try {
        await server.open("src/report.ts", file)
        expect(await server.diagnostics(file)).toEqual([])
        fixture.write("src/people.ts", WITHOUT_YEAR)
        server.rpc.notify("workspace/didChangeWatchedFiles", {
          changes: [{ uri: server.uri("src/people.ts"), type: 2 }],
        })
        const found = await eventually(
          async () => (await server.diagnostics(file)).at(0),
          () => YEAR_ERROR,
        )
        expect(found.message).toContain(YEAR_ERROR)
        expect(found.start.line).toBe(4)
      } finally {
        server.rpc.close()
      }
    },
    TIMEOUT,
  )
})

describe("the editor", () => {
  let server: LanguageServer
  const SQL = "src/top-spenders.sql"
  const CALLER = "src/report.ts"

  beforeAll(async () => {
    server = new LanguageServer(project())
    await server.open(CALLER, SQL)
  }, TIMEOUT)

  afterAll(() => server.rpc.close())

  const SINCE = [`${CALLER}:4 since`, `${SQL}:5 since`]

  it("goes from a parameter to the SQL file", async () => {
    expect(await server.definition(CALLER, "since")).toEqual([`${SQL}:5 since`])
  })

  it("renames a parameter in both files, from either", async () => {
    for (const [file, needle, skip] of [
      [CALLER, "since", 0],
      [SQL, ":since", 1],
    ] as const) {
      expect(await server.rename(file, needle, skip)).toEqual(SINCE)
    }
  })

  it("renames every use of a parameter", async () => {
    const result = await server.rpc.request("textDocument/rename", {
      ...server.at(SQL, ":since", 1),
      newName: "after",
    })
    const edits = JSON.stringify(result).match(/"newText":"after"/g)
    expect(edits).toHaveLength(3)
  })

  it("finds the uses of a parameter in both files", async () => {
    expect(await server.references(SQL, ":since", 1)).toEqual(SINCE)
    expect(await server.references(CALLER, "since")).toEqual(SINCE)
  })

  it("goes from a result column to the SQL file", async () => {
    expect(await server.definition(CALLER, "row?.spent", 5)).toEqual([`${SQL}:2 spent`])
    expect(await server.definition(CALLER, "row.name", 4)).toEqual([`${SQL}:2 name`])
  })

  it("renames a result column in the file only where it has an alias", async () => {
    expect(await server.rename(CALLER, "row?.spent", 5)).toEqual(
      expect.arrayContaining([`${CALLER}:8 spent`, `${SQL}:2 spent`, `${SQL}:7 spent`]),
    )
    const written = await server.rename(CALLER, "row.name", 4)
    expect(written.filter((place) => place.startsWith(SQL))).toEqual([])
  })
})
