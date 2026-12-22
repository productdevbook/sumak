import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { CachedEngine, SqlCache } from "../../src/sql/cache.ts"
import type { EngineReport, SqlEngine } from "../../src/sql/engine.ts"
import { mysqlSqlFiles } from "../../src/sql/mysql/index.ts"
import { parseSqlFile } from "../../src/sql/parse.ts"
import { SqlFileProblem } from "../../src/sql/problem.ts"

let dir: string
let path: string
let asked: string[]
let opened: number
let closed: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sumak-cache-"))
  path = join(dir, "sumak.sql-cache.json")
  asked = []
  opened = 0
  closed = 0
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const { render } = mysqlSqlFiles.server!
const parse = (text: string) => parseSqlFile(text, mysqlSqlFiles.lex)

async function openServer(): Promise<SqlEngine> {
  opened++
  return {
    version: "MySQL",
    describe: async (file): Promise<EngineReport> => {
      asked.push(file.text)
      return {
        ...render(file),
        params: [],
        columns: [
          {
            name: "id",
            type: { name: "int", type: "number", array: false },
            source: { table: "users", column: "id" },
            notNull: true,
          },
        ],
        tables: ["users"],
        opaque: false,
      }
    },
    typeOfColumn: async (table, column) => {
      asked.push(`${table}.${column}`)
      return { name: "int", type: "number", array: false }
    },
    close: async () => {
      closed++
    },
  }
}

const engine = (open: (() => Promise<SqlEngine>) | undefined, id = "schema 1") =>
  new CachedEngine({ cache: new SqlCache(path), id, render, variable: "DESCRIBE_URL", open })

const TEXT = "SELECT id FROM users"

describe("the cache of what a server says", () => {
  it("asks once, and without the server answers the same", async () => {
    const online = engine(openServer)
    const first = await online.describe(parse(TEXT), new Map())
    expect(await online.describe(parse(TEXT), new Map())).toEqual(first)
    expect(await online.typeOfColumn("users", "id")).toMatchObject({ type: "number" })
    expect(asked).toEqual([TEXT, "users.id"])
    expect(opened).toBe(1)
    await online.close()
    expect(closed).toBe(1)

    const offline = engine(undefined)
    expect(await offline.describe(parse(TEXT), new Map())).toEqual(first)
    expect(await offline.typeOfColumn("users", "id")).toMatchObject({ type: "number" })
    expect(asked).toHaveLength(2)
  })

  it("names the variable when a statement is not in it and no server is", async () => {
    const problem = await engine(undefined)
      .describe(parse(`-- why\n${TEXT}`), new Map())
      .catch((error: unknown) => error)
    expect(problem).toBeInstanceOf(SqlFileProblem)
    expect(problem).toMatchObject({
      message:
        "this statement is not in sumak.sql-cache.json; set DESCRIBE_URL to the URL of a server that can describe it",
      span: { start: 7, end: 13 },
    })
  })

  it("does not answer for another schema or another text", async () => {
    await engine(openServer).describe(parse(TEXT), new Map())
    await expect(engine(undefined, "schema 2").describe(parse(TEXT), new Map())).rejects.toThrow(
      SqlFileProblem,
    )
    await expect(engine(undefined).describe(parse(`${TEXT} -- x`), new Map())).rejects.toThrow(
      SqlFileProblem,
    )
  })

  it("answers for the same text with the line ends of Windows", async () => {
    await engine(openServer).describe(parse("SELECT id\nFROM users"), new Map())
    const offline = await engine(undefined).describe(parse("SELECT id\r\nFROM users"), new Map())
    expect(offline.sql).toBe("SELECT id\r\nFROM users")
  })

  it("holds no SQL, in an order that does not change, and leaves no other file", async () => {
    await engine(openServer).describe(parse(TEXT), new Map())
    await engine(openServer).describe(parse("SELECT id FROM users LIMIT 1"), new Map())
    const text = readFileSync(path, "utf8")
    expect(text).not.toContain("SELECT")
    const { statements } = JSON.parse(text) as { statements: Record<string, unknown> }
    expect(Object.keys(statements)).toHaveLength(2)
    expect(Object.keys(statements)).toEqual(Object.keys(statements).sort())
    expect(readdirSync(dir)).toEqual(["sumak.sql-cache.json"])
  })

  it("keeps what another process wrote meanwhile", async () => {
    const [a, b] = [engine(openServer), engine(openServer)]
    await a.describe(parse(TEXT), new Map())
    await b.describe(parse("SELECT id FROM users LIMIT 1"), new Map())
    const { statements } = JSON.parse(readFileSync(path, "utf8")) as { statements: object }
    expect(Object.keys(statements)).toHaveLength(2)
  })

  it("refuses a file it did not write", () => {
    writeFileSync(path, "<<<<<<< HEAD")
    expect(() => new SqlCache(path)).toThrow(/is not a cache sumak wrote/)
  })

  it("tells a server that does not answer from a wrong statement, and tries again", async () => {
    let up = false
    const one = engine(async () => {
      if (!up) throw new Error("connect ECONNREFUSED")
      return openServer()
    })
    await expect(one.describe(parse(TEXT), new Map())).rejects.toMatchObject({
      option: "url",
      message: "the server DESCRIBE_URL names does not answer: connect ECONNREFUSED",
    })
    up = true
    expect((await one.describe(parse(TEXT), new Map())).tables).toEqual(["users"])
  })

  it("closes the connection when nothing is asked for a second", async () => {
    let gone = false
    const server = { ...(await openServer()), close: async () => void (gone = true) }
    await engine(async () => server).describe(parse(TEXT), new Map())
    expect(gone).toBe(false)
    await expect.poll(() => gone, { timeout: 5000 }).toBe(true)
  })
})
