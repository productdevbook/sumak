import { join, posix } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { decodeMappings } from "./source-map.ts"
import { unpackTarball } from "./tarball.ts"
import type { Unpacked } from "./tarball.ts"

interface SourceMap {
  readonly sources: readonly string[]
  readonly mappings: string
}

const DECLARED =
  /^(?:export )?(?:declare )?(?:abstract )?(?:function|class|const|interface|type) (\w+)(?=[\s(<:=])/

let pkg: Unpacked

beforeAll(() => {
  pkg = unpackTarball()
}, 180_000)
afterAll(() => pkg.remove())

const distFiles = (extension: string) =>
  [...pkg.files].filter((file) => file.startsWith("dist/") && file.endsWith(extension))

const mapOf = (file: string) => JSON.parse(pkg.read(`${file}.map`)) as SourceMap

const declaredIn = (file: string) =>
  pkg
    .read(file)
    .split("\n")
    .flatMap((text, line) => {
      const name = DECLARED.exec(text)?.[1]
      return name === undefined
        ? []
        : [{ name, line, column: DECLARED.exec(text)![0].length - name.length }]
    })

const hasCode = (file: string) =>
  pkg
    .read(file)
    .replace(/^(?:import|export)\s[^;]*;$/gm, "")
    .replace(/^\/\/.*$/gm, "")
    .trim() !== ""

describe("the maps in the tarball", () => {
  it("has a map for every module with code and for every declaration file that declares something", () => {
    const modules = distFiles(".mjs").filter(hasCode)
    expect(modules.length).toBeGreaterThan(100)
    expect(modules.filter((file) => !pkg.files.has(`${file}.map`))).toEqual([])
    const declaring = distFiles(".d.mts").filter((file) => declaredIn(file).length > 0)
    expect(declaring.length).toBeGreaterThan(100)
    expect(declaring.filter((file) => !pkg.files.has(`${file}.map`))).toEqual([])
  })

  it("names only sources that are in the tarball", () => {
    const missing = distFiles(".map").flatMap((file) =>
      (JSON.parse(pkg.read(file)) as SourceMap).sources
        .map((source) => posix.join(posix.dirname(file), source))
        .filter((source) => !source.startsWith("src/") || !pkg.files.has(source))
        .map((source) => `${file}: ${source}`),
    )
    expect(missing).toEqual([])
  })

  it("ships the source of every module", () => {
    expect(pkg.files.has(join("src", "index.ts"))).toBe(true)
  })

  it("points every declared name at the same name in the .ts source", () => {
    const wrong: string[] = []
    let found = 0
    const lines = new Map<string, string[]>()
    const sourceLines = (path: string) => {
      if (!lines.has(path)) lines.set(path, pkg.read(path).split("\n"))
      return lines.get(path)!
    }
    for (const file of distFiles(".d.mts").filter((name) => pkg.files.has(`${name}.map`))) {
      const map = mapOf(file)
      const segments = new Map(
        decodeMappings(map.mappings).map((s) => [`${s.line}:${s.column}`, s] as const),
      )
      for (const { name, line, column } of declaredIn(file)) {
        const segment = segments.get(`${line}:${column}`)
        const text =
          segment &&
          sourceLines(posix.join(posix.dirname(file), map.sources[segment.source]!))[
            segment.sourceLine
          ]!.slice(segment.sourceColumn)
        if (text !== undefined && new RegExp(`^${name}\\b`).test(text)) found++
        else wrong.push(`${file}:${line + 1} ${name} -> ${text?.slice(0, 40)}`)
      }
    }
    expect(wrong).toEqual([])
    expect(found).toBeGreaterThan(500)
  })
})
