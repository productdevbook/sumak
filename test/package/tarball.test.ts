import { posix } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { importSpecifiers, unpackTarball } from "./tarball.ts"
import type { Unpacked } from "./tarball.ts"

let pkg: Unpacked

beforeAll(() => {
  pkg = unpackTarball()
}, 180_000)
afterAll(() => pkg.remove())

const inTarball = (path: string) => pkg.files.has(posix.normalize(path))

describe("the packed package", () => {
  it("has the file of every exports and bin target", () => {
    const targets = [
      ...Object.values(pkg.manifest.exports).flatMap((entry) => [entry.types, entry.default]),
      ...Object.values(pkg.manifest.bin),
    ]
    expect(targets.length).toBeGreaterThan(20)
    expect(targets.filter((target) => !inTarball(target))).toEqual([])
  })

  it("writes bin.sumak without ./", () => {
    expect(pkg.manifest.bin).toEqual({ sumak: "bin/sumak.mjs" })
  })

  it("holds dist, bin, src, the changelog and the package files, nothing else", () => {
    const roots = new Set([...pkg.files].map((file) => file.split("/")[0]!))
    expect([...roots].toSorted()).toEqual([
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
      "bin",
      "dist",
      "package.json",
      "src",
    ])
  })

  it("imports no .ts specifier from dist", () => {
    const offenders = [...pkg.files]
      .filter((file) => /^dist\/.*\.m(?:js|ts)$/.test(file))
      .flatMap((file) =>
        importSpecifiers(pkg.read(file))
          .filter((specifier) => specifier.endsWith(".ts"))
          .map((specifier) => `${file}: ${specifier}`),
      )
    expect(offenders).toEqual([])
  })
})
