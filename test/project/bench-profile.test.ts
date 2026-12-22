import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterAll, describe, expect, it } from "vitest"

import { locator, summarize, summarizePhases } from "../../bench/src/profile.ts"
import type { CallFrame, CpuProfile, PhasedRun } from "../../bench/src/profile.ts"

const frame = (functionName: string, url = "file:///x/dist/a.mjs", lineNumber = 0): CallFrame => ({
  functionName,
  url,
  lineNumber,
  columnNumber: 0,
})
const native = (functionName: string) => frame(functionName, "", -1)
const LOOP = frame("measureQuery", "file:///x/bench/src/profiled.ts")
const at = ({ url, lineNumber }: CallFrame) => (url === "" ? "" : `${url}:${lineNumber + 1}`)

const NODES: CpuProfile["nodes"] = [
  { id: 1, callFrame: native("(root)"), children: [2, 9] },
  { id: 2, callFrame: frame("", "file:///x/bench/src/profiled.ts"), children: [3, 4] },
  { id: 3, callFrame: frame("print") },
  { id: 4, callFrame: LOOP, children: [5] },
  { id: 5, callFrame: frame("compile"), children: [6, 8] },
  { id: 6, callFrame: frame("print"), children: [7] },
  { id: 7, callFrame: frame("print") },
  { id: 8, callFrame: frame("optimize") },
  { id: 9, callFrame: native("(garbage collector)") },
]

/** Each sample lasts until the next one. */
const profile = (samples: readonly (readonly [id: number, time: number])[]): CpuProfile => ({
  nodes: NODES,
  samples: samples.map(([id]) => id),
  timeDeltas: [0, ...samples.map(([, time]) => time)],
})

describe("summarize", () => {
  const measured = summarize(
    profile([
      [3, 1000],
      [9, 1000],
      [4, 10],
      [5, 20],
      [6, 10],
      [7, 30],
      [9, 20],
      [8, 10],
      [3, 1000],
    ]),
    at,
  )

  it("reads only from the first to the last sample of the measured loop", () => {
    expect(measured.samples).toBe(6)
  })

  it("orders by the time in the function itself, with the garbage collector in it", () => {
    expect(measured.bySelf).toEqual([
      { name: "print", at: "file:///x/dist/a.mjs:1", self: 0.4, total: 0.4 },
      { name: "compile", at: "file:///x/dist/a.mjs:1", self: 0.2, total: 0.7 },
      { name: "(garbage collector)", at: "", self: 0.2, total: 0.2 },
      { name: "optimize", at: "file:///x/dist/a.mjs:1", self: 0.1, total: 0.1 },
    ])
  })

  it("orders by the time with what is called, and counts a function that calls itself once", () => {
    expect(measured.byTotal.map(({ name, total }) => [name, total])).toEqual([
      ["compile", 0.7],
      ["print", 0.4],
      ["(garbage collector)", 0.2],
      ["optimize", 0.1],
    ])
  })

  it("keeps the first ones", () => {
    const samples = profile([
      [5, 20],
      [6, 10],
    ])
    expect(summarize(samples, at, 1).bySelf.map(({ name }) => name)).toEqual(["compile"])
  })

  it("throws when the loop was never sampled", () => {
    expect(() => summarize(profile([[3, 10]]), at)).toThrow("no sample of the measured loop")
  })
})

describe("summarizePhases", () => {
  const run = (startTime: number): PhasedRun => ({
    profile: {
      ...profile([
        [3, 10],
        [5, 20],
        [6, 10],
        [8, 30],
        [9, 50],
      ]),
      startTime,
    },
    marks: [startTime + 5, startTime + 35, startTime + 70],
  })

  it("puts each sample in the phase it was taken in and leaves out the rest", () => {
    const [compiled, evaluated, ...more] = summarizePhases([run(1000)], at)
    expect(more).toEqual([])
    expect([compiled!.samples, evaluated!.samples]).toEqual([2, 1])
    expect(compiled!.bySelf.map(({ name, self }) => [name, self])).toEqual([
      ["compile", 20 / 30],
      ["print", 10 / 30],
    ])
    expect(evaluated!.bySelf.map(({ name, self }) => [name, self])).toEqual([["optimize", 1]])
  })

  it("adds up the runs, each on its own clock", () => {
    const [compiled, evaluated] = summarizePhases([run(0), run(5000)], at)
    expect([compiled!.samples, evaluated!.samples]).toEqual([4, 2])
    expect(compiled!.byTotal[0]).toMatchObject({ name: "compile", total: 1 })
  })

  it("throws when no sample is between the marks", () => {
    expect(() => summarizePhases([{ ...run(0), marks: [9000, 9001] }], at)).toThrow(
      "no sample between the marks",
    )
  })
})

describe("locator", () => {
  const dir = mkdtempSync(join(tmpdir(), "sumak-profile-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const url = (name: string) => pathToFileURL(join(dir, name)).href

  it("names the line in the source when there is a source map", () => {
    // Line 1 of the built file is line 1 of the source, and line 2 is line 5.
    const map = { version: 3, sources: ["../src/a.ts"], names: [], mappings: "AAAA;AAIA" }
    writeFileSync(join(dir, "a.mjs.map"), JSON.stringify(map))
    const locate = locator(dir)
    expect(locate(frame("f", url("a.mjs"), 0))).toBe("../src/a.ts:1")
    expect(locate(frame("f", url("a.mjs"), 1))).toBe("../src/a.ts:5")
  })

  it("names the file itself without one, and leaves the rest as it is", () => {
    const locate = locator(dir)
    expect(locate(frame("f", url("b.mjs"), 6))).toBe("b.mjs:7")
    expect(locate(frame("f", "node:internal/timers", 6))).toBe("node:internal/timers:7")
    expect(locate(native("(garbage collector)"))).toBe("")
  })
})
