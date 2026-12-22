import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { ensureDist, LanguageServer, SqlProjectFixture } from "../sql/sql-project.ts"

const FILE = "src/writes.ts"
const FILES = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: {
      target: "esnext",
      module: "esnext",
      moduleResolution: "bundler",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      types: [],
    },
    include: ["src"],
  }),
  "src/schema.ts": `import { defineSchema, serial, text } from "sumak"

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      /** The name other people see. */
      nickname: text().notNull(),
      /** Who wrote the row last. */
      editor: text(),
    },
  },
})
`,
  [FILE]: `import { db } from "./db.js"

export const one = db.insertInto("users").values({ nickname: "one", editor: "one" })
export const many = db.insertMany("users", [{ nickname: "many" }])
export const upsert = one.onConflict(["id"]).doUpdate({ editor: "upsert" })
export const update = db.update("users").set({ nickname: "update", editor: "update" })
`,
}
const NICKNAME = "src/schema.ts:8 nickname"
const EDITOR = "src/schema.ts:10 editor"

let project: SqlProjectFixture
let server: LanguageServer

beforeAll(async () => {
  ensureDist()
  project = new SqlProjectFixture(FILES)
  for (const file of ["src/people.ts", "src/report.ts", "src/top-spenders.sql"])
    project.remove(file)
  server = new LanguageServer(project)
  await server.open(FILE)
}, 240_000)

afterAll(() => {
  server.rpc.close()
  project.remove()
})

describe("a key of a written row, in an editor", () => {
  it("compiles", async () => {
    expect(await server.diagnostics(FILE)).toEqual([])
  })

  it.each([
    ["values()", 'nickname: "one"', NICKNAME],
    ["values(), an optional column", 'editor: "one"', EDITOR],
    ["insertMany()", 'nickname: "many"', NICKNAME],
    ["doUpdate()", 'editor: "upsert"', EDITOR],
    ["set()", 'nickname: "update"', NICKNAME],
    ["set(), an optional column", 'editor: "update"', EDITOR],
  ])("goes to the column of the schema: %s", async (_, key, column) => {
    expect(await server.definition(FILE, key)).toContain(column)
  })

  it.each([
    ["values()", 'nickname: "one"', "The name other people see."],
    ["values(), an optional column", 'editor: "one"', "Who wrote the row last."],
    ["doUpdate()", 'editor: "upsert"', "Who wrote the row last."],
    ["set()", 'nickname: "update"', "The name other people see."],
  ])("shows the JSDoc of the column: %s", async (_, key, text) => {
    expect(await server.hover(FILE, key)).toContain(text)
  })
})
