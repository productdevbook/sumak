import { describe, expect, it } from "vitest"

import { functionRows, functionTable } from "../../scripts/function-table.ts"
import * as all from "../../src/query/functions.ts"

const cells = (name: string) =>
  functionTable()
    .split("\n")
    .find((line) => line.startsWith(`| \`${name}\` `))
    ?.split("|")
    .slice(2, -1)
    .map((cell) => cell.trim())

describe("the function table", () => {
  it("has one row for every function an entry exports", () => {
    const functions = Object.keys(all).filter((name) => /^[a-z]/.test(name))
    expect(functionRows().map((row) => row.name)).toEqual(functions.toSorted())
  })

  it("says which entries export a function", () => {
    expect(functionTable().split("\n")[0]).toMatch(
      /^\| Function +\| `sumak\/pg` \| `sumak\/mysql` \| `sumak\/sqlite` \| `sumak\/mssql` \|$/,
    )
    expect(cells("lpad")).toEqual(["yes", "yes", "no", "no"])
    expect(cells("repeat")).toEqual(["yes", "yes", "no", "yes"])
    expect(cells("random")).toEqual(["yes", "yes", "yes", "no"])
    expect(cells("dateDiff")).toEqual(["yes", "yes", "yes", "yes"])
    expect(cells("jsonContains")).toEqual(["yes", "yes", "no", "no"])
    expect(cells("l2Distance")).toEqual(["yes", "no", "no", "no"])
    expect(cells("highlight")).toEqual(["yes", "no", "yes", "no"])
  })
})
