import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

const here = resolve("test/types/problems")
const cases = join(here, "cases")
const run = join(here, ".run")
const root = resolve(".")
const directive = "// @ts-expect-error"

interface Located {
  readonly name: string
  readonly file: string
  readonly line: number
}

function locate(): Located[] {
  const found: Located[] = []
  for (const file of readdirSync(cases).filter((f) => f.endsWith(".ts"))) {
    const lines = readFileSync(join(cases, file), "utf8").split("\n")
    lines.forEach((text, index) => {
      if (!text.trim().startsWith(directive)) return
      const name = lines
        .slice(0, index)
        .reverse()
        .find((l) => l.startsWith("// problem: "))
      if (name === undefined) throw new Error(`${file}:${index + 1} has no "// problem:" label`)
      found.push({ name: name.slice("// problem: ".length), file, line: index + 2 })
    })
  }
  return found
}

interface Diagnostic {
  readonly code: string
  readonly text: string
}

let diagnostics = new Map<string, Diagnostic>()

beforeAll(() => {
  rmSync(run, { recursive: true, force: true })
  mkdirSync(run, { recursive: true })
  for (const file of readdirSync(cases).filter((f) => f.endsWith(".ts"))) {
    const source = readFileSync(join(cases, file), "utf8")
      .split("\n")
      .map((l) => (l.trim().startsWith(directive) ? "// expected to fail" : l))
      .join("\n")
    writeFileSync(join(run, file), source)
  }
  writeFileSync(
    join(run, "tsconfig.json"),
    JSON.stringify({
      extends: "../../../../tsconfig.json",
      compilerOptions: { noEmit: true, declaration: false, declarationMap: false },
      include: ["./*.ts"],
    }),
  )
  let output = ""
  try {
    execFileSync(join(root, "node_modules", ".bin", "tsc"), [
      "-p",
      join(run, "tsconfig.json"),
      "--pretty",
      "false",
    ])
  } catch (error) {
    output = String((error as { stdout?: { toString(): string } }).stdout ?? "")
  }
  const first = new Map<string, Diagnostic>()
  let current: { key: string; code: string; lines: string[] } | undefined
  const close = () => {
    if (current && !first.has(current.key)) {
      first.set(current.key, {
        code: current.code,
        text: current.lines.join("\n").replaceAll('\\"', '"'),
      })
    }
  }
  for (const line of output.split("\n")) {
    const match = /^(?:.*[\\/])?([^\\/(]+)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(line)
    if (match) {
      close()
      current = { key: `${match[1]}:${match[2]}`, code: match[3]!, lines: [match[4]!] }
    } else if (current && /^\s/.test(line)) {
      current.lines.push(line)
    }
  }
  close()
  diagnostics = first
}, 120_000)

afterAll(() => {
  rmSync(run, { recursive: true, force: true })
})

describe("type errors name the problem", () => {
  const located = locate()

  it("every labelled line fails with the expected diagnostic", () => {
    const seen: Record<string, string | undefined> = {}
    for (const { name, file, line } of located)
      seen[name] = diagnostics.get(`${file}:${line}`)?.code
    expect(seen).toEqual(
      Object.fromEntries(Object.entries(PROBLEMS).map(([name, { code }]) => [name, code])),
    )
  })

  it.each(Object.entries(PROBLEMS).filter(([, p]) => p.message !== null))(
    "%s: the first diagnostic carries the Problem message",
    (name, problem) => {
      const at = located.find((c) => c.name === name)!
      expect(diagnostics.get(`${at.file}:${at.line}`)?.text).toContain(problem.message)
    },
  )

  it("reports no diagnostic outside the labelled lines", () => {
    const labelled = new Set(located.map((c) => `${c.file}:${c.line}`))
    expect([...diagnostics.keys()].filter((k) => !labelled.has(k))).toEqual([])
  })
})

// An overloaded method reports only its last overload, so the Problem of an earlier one is not in the text.
const PROBLEMS: Record<string, { code: string; message: string | null }> = {
  "ambiguous column": {
    code: "TS2769",
    message: 'ambiguous column "id": users.id and posts.id; select it with a callback',
  },
  "alias already in the query": { code: "TS2769", message: null },
  "selectAll() of two tables with one name": {
    code: "TS2741",
    message: 'selectAll() would return the column "id" more than once',
  },
  "set operation columns": {
    code: "TS2345",
    message: "set operation: the two queries select different columns",
  },
  "recursive step columns": {
    code: "TS2322",
    message: "recursive step: it must select the same columns as the seed",
  },
  "many() without returning": {
    code: "TS2741",
    message: "many(), one() and first() need .returning(...) first",
  },
  gate: { code: "TS2769", message: "RETURNING is not available on mysql" },
  "doUpdate without a target": {
    code: "TS2741",
    message: "doUpdate() needs a conflict target: pass the columns to onConflict([...])",
  },
  "update join without from": {
    code: "TS2741",
    message: "UPDATE ... JOIN on pg needs .from(table) first",
  },
  "insert without a required column": { code: "TS2322", message: "required in type '{ name: " },
  "insert select with an extra column": {
    code: "TS2345",
    message: 'the query selects "age", which is not in the column list',
  },
  "insert select without a required column": {
    code: "TS2345",
    message: 'the column list is missing the required "name"',
  },
  "unknown column in a table option": { code: "TS2345", message: 'unknown column "nope"' },
  "reference to a missing table": {
    code: "TS2322",
    message: 'references "nope.id" which is not a table.column of this schema',
  },
}
