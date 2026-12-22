import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { InvalidConfigError } from "../../src/errors.ts"
import { parseJsonc, readSqlTsconfig } from "../../src/sql/tsconfig.ts"

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sumak-tsconfig-")))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function write(files: Record<string, unknown>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content))
  }
}

const MAPPERS = [{ package: "sumak", extensions: [".sql"], options: { schema: "./schema.ts" } }]
const read = (path = "tsconfig.json") => readSqlTsconfig(join(root, path))
const found = (path?: string) =>
  read(path)
    .sqlFiles()
    .map((file) => relative(root, file))

describe("the tsconfig sumak shares with TypeScript", () => {
  it("is JSON with comments and trailing commas", () => {
    expect(
      parseJsonc(`\uFEFF{ // a "comment"
        "a": "// no comment, /* nor here */ ,]", /* , */
        "b": [1, 2, ],
      }`),
    ).toEqual({ a: "// no comment, /* nor here */ ,]", b: [1, 2] })
  })

  it("gives the options of the entry for sumak", () => {
    write({
      "tsconfig.json": { contentMappers: [{ package: "other", options: { a: 1 } }, ...MAPPERS] },
    })
    expect(read()).toMatchObject({
      file: join(root, "tsconfig.json"),
      options: { schema: "./schema.ts" },
      outDir: undefined,
      rootDir: root,
    })
  })

  it("takes from what it extends what it does not say, with the paths of that file", () => {
    write({
      "base/tsconfig.base.json": {
        contentMappers: MAPPERS,
        include: ["../src"],
        compilerOptions: { outDir: "../dist", rootDir: "${configDir}/src" },
      },
      "node_modules/shared/tsconfig.json": { compilerOptions: { outDir: "elsewhere" } },
      "tsconfig.json": { extends: ["shared/tsconfig.json", "./base/tsconfig.base"] },
      "src/a.sql": "",
      "base/b.sql": "",
    })
    const config = read()
    expect(config.outDir).toBe(join(root, "dist"))
    expect(config.rootDir).toBe(join(root, "src"))
    expect(found()).toEqual(["src/a.sql"])
  })

  it.each<[string, object, string[]]>([
    ["no include", {}, ["a.sql", "src/b.sql", "src/deep/c.sql"]],
    ["a directory", { include: ["src"] }, ["src/b.sql", "src/deep/c.sql"]],
    [
      "the TypeScript of a directory",
      { include: ["src/**/*.ts"] },
      ["src/b.sql", "src/deep/c.sql"],
    ],
    ["one level", { include: ["src/*"] }, ["src/b.sql"]],
    ["files", { files: ["a.sql", "src/main.ts"] }, ["a.sql"]],
    ["an exclude", { include: ["src"], exclude: ["src/deep"] }, ["src/b.sql"]],
    ["an exclude with a wildcard", { exclude: ["**/deep", "a.*"] }, ["src/b.sql"]],
    ["an outDir", { compilerOptions: { outDir: "src/deep" } }, ["a.sql", "src/b.sql"]],
  ])("finds the SQL files of %s", (_, config, files) => {
    write({
      "tsconfig.json": { contentMappers: MAPPERS, ...config },
      "a.sql": "",
      "src/b.sql": "",
      "src/deep/c.sql": "",
      "node_modules/x/d.sql": "",
      ".hidden/e.sql": "",
    })
    expect(found()).toEqual(files)
  })

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["is not there", {}, /there is no .*tsconfig\.json/],
    ["is not JSON", { "tsconfig.json": "{" }, /tsconfig\.json: /],
    ["has no entry for sumak", { "tsconfig.json": {} }, /no entry for sumak in contentMappers/],
    ["extends nothing", { "tsconfig.json": { extends: "nope" } }, /extends nope, which is not/],
    ["extends itself", { "tsconfig.json": { extends: "./tsconfig.json" } }, /extends itself/],
  ])("says so when it %s", (_, files, message) => {
    write(files)
    expect(() => read()).toThrow(InvalidConfigError)
    expect(() => read()).toThrow(message)
  })
})
