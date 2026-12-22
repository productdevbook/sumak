import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, resolve } from "node:path"

import { describe, expect, expectTypeOf, it } from "vitest"

import { ABSTRACT_ERRORS, ERROR_SAMPLES, errorRows, errorTable } from "../scripts/error-table.ts"
import * as cli from "../src/cli/index.ts"
import { UnexpectedRowCountError } from "../src/driver/execute.ts"
import {
  AbortError,
  ConflictingClausesError,
  InternalError,
  InvalidConfigError,
  NoReturningError,
  SecurityError,
  SumakError,
  UnsafeInputError,
} from "../src/index.ts"
import type { SumakErrorCode } from "../src/index.ts"
import * as main from "../src/index.ts"
import * as migrate from "../src/migrate.ts"

const root = resolve(".")

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return name.endsWith(".ts") ? [path] : []
  })
}

describe("no plain error is created in src/", () => {
  const forbidden = [
    /\bthrow new Error\(/,
    /\bnew TypeError\(/,
    /\bnew RangeError\(/,
    /\bnew SyntaxError\(/,
    /\bextends Error\b/,
  ]

  it("holds in every file except the RolledBack sentinels and the SumakError base", () => {
    const offenders: string[] = []
    for (const file of sourceFiles(join(root, "src"))) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (/^class RolledBack extends Error \{\}$/.test(line)) return
          if (/^export abstract class SumakError extends Error \{$/.test(line)) return
          if (forbidden.some((pattern) => pattern.test(line)))
            offenders.push(`${file.slice(root.length + 1)}:${index + 1}: ${line.trim()}`)
        })
    }
    expect(offenders).toEqual([])
  })

  it("lets only the RolledBack name escape", () => {
    const sentinels = sourceFiles(join(root, "src")).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/class (\w+) extends Error\b/g)].map((m) => m[1]),
    )
    expect(new Set(sentinels)).toEqual(new Set(["RolledBack", "SumakError"]))
  })
})

describe("every exported error class", () => {
  const exported = (mod: Record<string, unknown>): string[] =>
    Object.entries(mod)
      .filter(
        ([, value]) =>
          typeof value === "function" &&
          (value as { prototype: unknown }).prototype instanceof SumakError,
      )
      .map(([name]) => name)

  const names = new Set([...exported(main), ...exported(migrate), ...exported(cli)])
  const concrete = [...names].filter((name) => !ABSTRACT_ERRORS.includes(name))

  it("has a sample, so the table lists it", () => {
    const sampled = new Set(ERROR_SAMPLES.map((sample) => sample.name))
    expect([...concrete].filter((name) => !sampled.has(name))).toEqual([])
    expect([...sampled].filter((name) => !names.has(name))).toEqual([])
  })

  it("extends SumakError and carries a well-formed code", () => {
    for (const sample of ERROR_SAMPLES) {
      const error = sample.make()
      expect(error, sample.name).toBeInstanceOf(SumakError)
      expect(error, sample.name).toBeInstanceOf(Error)
      expect(error.code, sample.name).toMatch(/^SUMAK_[A-Z]+(_[A-Z]+)+$/)
      expect(error.name, sample.name).toBe(sample.name)
    }
  })

  it("has a code of its own, unique across classes", () => {
    const byClass = new Map<string, Set<string>>()
    for (const sample of ERROR_SAMPLES) {
      const codes = byClass.get(sample.name) ?? new Set<string>()
      codes.add(sample.make().code)
      byClass.set(sample.name, codes)
    }
    const owner = new Map<string, string>()
    for (const [name, codes] of byClass) {
      for (const code of codes) {
        expect(owner.get(code), `${code} is used by ${owner.get(code)} and ${name}`).toBeUndefined()
        owner.set(code, name)
      }
    }
    expect(errorRows()).toHaveLength(ERROR_SAMPLES.length)
  })

  it("keeps abstract parents out of the table", () => {
    expect(ABSTRACT_ERRORS).toEqual(["SumakError", "SecurityError", "UnexpectedRowCountError"])
    expect(new UnsafeInputError("x")).toBeInstanceOf(SecurityError)
  })

  it("types its code as a member of SumakErrorCode", () => {
    expectTypeOf<InstanceType<typeof AbortError>["code"]>().toEqualTypeOf<"SUMAK_RUN_ABORTED">()
    expectTypeOf<InstanceType<typeof InternalError>["code"]>().toEqualTypeOf<"SUMAK_INTERNAL_BUG">()
    expectTypeOf<InstanceType<typeof ConflictingClausesError>["code"]>().toExtend<SumakErrorCode>()
    expectTypeOf<
      InstanceType<typeof NoReturningError>["code"]
    >().toEqualTypeOf<"SUMAK_QUERY_NO_RETURNING">()
    expectTypeOf<InstanceType<typeof cli.CliError>["code"]>().toEqualTypeOf<
      "SUMAK_CLI_USAGE" | "SUMAK_CLI_CONFIG" | "SUMAK_CLI_REFUSED"
    >()
  })
})

describe("the classes", () => {
  it("AbortError keeps its name, default message and cause", () => {
    const cause = new Error("signal reason")
    const error = new AbortError(undefined, { cause })
    expect(error.name).toBe("AbortError")
    expect(error.message).toBe("The operation was aborted.")
    expect(error.cause).toBe(cause)
    expect(error.code).toBe("SUMAK_RUN_ABORTED")
  })

  it("InternalError says it is a sumak bug", () => {
    expect(new InternalError("no printer").message).toBe(
      "internal error: no printer. This is a sumak bug; report it at https://github.com/productdevbook/sumak/issues",
    )
  })

  it("InvalidConfigError carries the option", () => {
    const error = new InvalidConfigError("unknown option", "optimise")
    expect(error.option).toBe("optimise")
    expect(error.code).toBe("SUMAK_CONFIG_INVALID")
  })

  it("UnexpectedRowCountError is abstract in the table and has two concrete children", () => {
    const children = ERROR_SAMPLES.map((s) => s.make()).filter(
      (error) => error instanceof UnexpectedRowCountError,
    )
    expect(children.map((error) => error.code).sort()).toEqual([
      "SUMAK_ROW_NOT_FOUND",
      "SUMAK_ROW_TOO_MANY",
    ])
  })
})

describe("the error table of docs/errors.md", () => {
  it("is the output of scripts/error-table.ts", () => {
    const page = readFileSync(join(root, "docs/errors.md"), "utf8")
    const start = page.indexOf("<!-- error-table:start -->")
    const end = page.indexOf("<!-- error-table:end -->")
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const body = page.slice(start + "<!-- error-table:start -->".length, end).trim()
    expect(body).toBe(errorTable())
  })
})
