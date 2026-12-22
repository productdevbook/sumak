import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { describe, expect, it } from "vitest"

import { DRIVERS } from "../../scripts/driver-table.ts"

const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
  exports: Record<string, unknown>
}
const drivers = Object.keys(manifest.exports)
  .filter((key) => key.startsWith("./drivers/"))
  .map((key) => key.slice("./drivers/".length))

describe("every driver sumak exports", () => {
  it("is found in package.json", () => {
    expect(drivers).toEqual(expect.arrayContaining(["pg", "mysql2", "better-sqlite3", "mssql"]))
  })

  it.each(drivers)("%s has a conformance test that runs the contract", (name) => {
    const file = join("test", "drivers", "conformance", `${name}.test.ts`)
    expect(existsSync(file), `${file} is missing`).toBe(true)
    const source = readFileSync(file, "utf8")
    expect(source).toMatch(/\bdriverContract\(/)
    // The adapter comes in directly, or through the helper that opens a live server.
    const imported = [...source.matchAll(/from "(\.[^"]+)"/g)].map((m) =>
      join(dirname(file), m[1]!),
    )
    const near = imported.flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(/from "(\.[^"]+)"/g)].map((m) =>
        join(dirname(path), m[1]!),
      ),
    )
    expect([...imported, ...near]).toContain(join("src", "drivers", `${name}.ts`))
    const { factory } = DRIVERS.find((row) => row.entry === name)!
    expect(source).toMatch(new RegExp(`\\b${factory}\\b`))
  })

  it.each(drivers)("%s's conformance test runs in CI", (name) => {
    const workflow = readFileSync(join(".github", "workflows", "ci.yml"), "utf8")
    expect(workflow).toContain(`test/drivers/conformance/${name}.test.ts`)
  })
})
