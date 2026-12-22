import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
  scripts: Record<string, string>
}
const [command, ...args] = scripts.typecheck!.split(" ")
const options = args.filter((arg) => !arg.endsWith(".json") && !arg.includes("/"))

let dir: string

function typecheck(): number | null {
  return spawnSync(resolve("node_modules/.bin/tsc"), [...options, join(dir, "app")]).status
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sumak-typecheck-"))
  mkdirSync(join(dir, "app"))
  mkdirSync(join(dir, "lib"))
  writeFileSync(join(dir, "lib/value.ts"), "export const value = 1\n")
  writeFileSync(
    join(dir, "app/main.ts"),
    'import { value } from "../lib/value.ts"\n\nexport const count: number = value\n',
  )
  writeFileSync(
    join(dir, "app/tsconfig.json"),
    JSON.stringify({ extends: resolve("tsconfig.json"), include: ["main.ts"], exclude: [] }),
  )
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("the typecheck script", () => {
  it("writes nothing but the build info git ignores, and sees a change outside of a project", () => {
    expect(command).toBe("tsc")
    const before = readdirSync(dir, { recursive: true, encoding: "utf8" })
    expect(typecheck()).toBe(0)
    const written = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
      (file) => !before.includes(file),
    )
    expect(written.filter((file) => !file.endsWith(".tsbuildinfo"))).toEqual([])
    expect(readFileSync(".gitignore", "utf8").split("\n")).toContain("*.tsbuildinfo")

    writeFileSync(join(dir, "lib/value.ts"), 'export const value = "one"\n')
    expect(typecheck()).not.toBe(0)
  }, 60_000)
})
