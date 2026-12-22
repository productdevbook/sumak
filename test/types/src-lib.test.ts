import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

const HAS = [
  "Promise.try(() => 1)",
  "new Set([1]).union(new Set([2]))",
  "[1].values().map((n) => n + 1)",
  'RegExp.escape("a.b")',
  "Promise.withResolvers<void>()",
  "Symbol.asyncDispose",
  "AbortSignal.timeout(1)",
]
const LACKS = [
  'new Map<string, number>().getOrInsert("a", 1)',
  "Math.sumPrecise([0.1, 0.2])",
  "new Uint8Array(1).toBase64()",
  "Iterator.concat([1], [2])",
]

let dir: string
let refused: Set<number>

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sumak-lib-"))
  writeFileSync(join(dir, "uses.ts"), [...HAS, ...LACKS].map((use) => `void ${use}\n`).join(""))
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      extends: resolve("tsconfig.src.json"),
      compilerOptions: { moduleDetection: "force" },
      include: ["uses.ts"],
    }),
  )
  let output = ""
  try {
    execFileSync(resolve("node_modules/.bin/tsc"), ["-p", dir, "--pretty", "false"])
  } catch (error) {
    output = String((error as { stdout?: { toString(): string } }).stdout ?? "")
  }
  refused = new Set([...output.matchAll(/uses\.ts\((\d+),/g)].map((match) => Number(match[1]) - 1))
}, 120_000)

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("the lib src is checked with", () => {
  it.each(HAS.map((use, line) => [use, line] as const))("has %s", (_, line) => {
    expect(refused).not.toContain(line)
  })

  it.each(LACKS.map((use, line) => [use, HAS.length + line] as const))("lacks %s", (_, line) => {
    expect(refused).toContain(line)
  })
})
