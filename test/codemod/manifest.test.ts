import { describe, expect, it } from "vitest"

import { rewrite } from "./rewrite.ts"

const manifest = (scripts: Record<string, string>, sumak = "^0.3.0") =>
  JSON.stringify({ name: "app", scripts, dependencies: { sumak } }, null, 2)

const scriptsOf = (scripts: Record<string, string>, sumak?: string) => {
  const { files, places, messages } = rewrite({ "package.json": manifest(scripts, sumak) })
  const { scripts: after } = JSON.parse(files["package.json"]!) as { scripts: object }
  return { scripts: after, places, messages }
}

describe("the scripts of package.json", () => {
  it("push where they ran migrate or migrate up", () => {
    const { scripts, places } = scriptsOf({
      up: "sumak migrate up",
      bare: "npx sumak migrate && node server.js",
      flags: "sumak migrate --config db/sumak.config.ts",
      plan: "sumak migrate plan",
      other: "knex migrate up",
    })
    expect(scripts).toEqual({
      up: "sumak migrate push",
      bare: "npx sumak migrate push && node server.js",
      flags: "sumak migrate push --config db/sumak.config.ts",
      plan: "sumak migrate plan",
      other: "knex migrate up",
    })
    expect(places).toEqual([])
  })

  it("keep up when the package has the migration files of 0.8", () => {
    const scripts = { up: "sumak migrate up" }
    expect(scriptsOf(scripts, "^0.8.0").scripts).toEqual(scripts)
    expect(scriptsOf(scripts, "^1.0.0").scripts).toEqual(scripts)
  })

  it("are reported where the command needs a decision", () => {
    const { scripts, places, messages } = scriptsOf({
      drop: "sumak migrate up --allow-destructive",
      sql: "sumak generate",
      read: "sumak introspect",
      hidden: "sumak migrate --config a.ts plan",
    })
    expect(scripts).toMatchObject({
      drop: "sumak migrate push --allow-destructive",
      sql: "sumak generate",
      read: "sumak introspect",
      hidden: "sumak migrate --config a.ts plan",
    })
    expect(places).toEqual([
      "package.json:4 #statements-that-lose-data-need---yes",
      "package.json:5 #the-migrate-commands",
      "package.json:6 #introspection-and-the-cli",
      "package.json:7 #the-migrate-commands",
    ])
    expect(messages[2]).toBe('script "read": `sumak introspect` needs --force to overwrite a file')
  })
})
