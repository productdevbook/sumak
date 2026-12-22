import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

import { anchorOf, HEADINGS, linkTo } from "../../packages/codemod/src/headings.ts"
import { CODEMOD_ON_NPM, userPages } from "../docs/pages.ts"

interface Manifest {
  readonly name: string
  readonly type: string
  readonly bin: Record<string, string>
  readonly files: string[]
  readonly engines: { readonly node: string }
  readonly dependencies?: Record<string, string>
  readonly devDependencies?: Record<string, string>
}
const read = (path: string) => readFileSync(path, "utf8")
const own = JSON.parse(read("packages/codemod/package.json")) as Manifest
const root = JSON.parse(read("package.json")) as Manifest

describe("the package sumak-codemod", () => {
  it("is a command with one dependency of its own", () => {
    expect(own.name).toBe("sumak-codemod")
    expect(own.type).toBe("module")
    expect(own.bin).toEqual({ "sumak-codemod": "bin/sumak-codemod.mjs" })
    expect(own.files).toEqual(["bin", "dist"])
    expect(Object.keys(own.dependencies!)).toEqual(["@babel/parser"])
    expect(read("packages/codemod/bin/sumak-codemod.mjs")).toMatch(/^#!\/usr\/bin\/env node\n/)
  })

  it("runs on the Node of 0.3, where the projects it rewrites still are", () => {
    expect(own.engines.node).toBe(">=22.12")
    expect(root.engines.node).toBe(">=24")
  })

  it("adds nothing to sumak, which tests it with the same parser", () => {
    expect(root.dependencies).toBeUndefined()
    expect(root.files.filter((name) => name.startsWith("packages"))).toEqual([])
    expect(root.devDependencies!["@babel/parser"]).toBe(own.dependencies!["@babel/parser"])
  })
})

describe("the pages a user reads", () => {
  const naming = [...userPages()].filter(([, text]) => text.includes("sumak-codemod"))

  it("name the package only when it is on npm, and then give its command", () => {
    expect(userPages().size).toBeGreaterThan(50)
    if (CODEMOD_ON_NPM) expect(userPages().get("MIGRATION.md")).toContain("npx sumak-codemod 1.0")
    else expect(naming.map(([path]) => path)).toEqual([])
  })
})

describe("the headings it points to", () => {
  const headings = [...read("MIGRATION.md").matchAll(/^#{2,4} (.+)$/gm)].map((m) => m[1]!)

  it.each(HEADINGS)("%s is one heading of MIGRATION.md", (heading) => {
    expect(headings.filter((name) => anchorOf(name) === anchorOf(heading))).toEqual([heading])
  })

  it("have the anchors of GitHub", () => {
    expect(linkTo("Statements that lose data need --yes")).toBe(
      "https://github.com/productdevbook/sumak/blob/main/MIGRATION.md#statements-that-lose-data-need---yes",
    )
    expect(anchorOf("MySQL, SQLite and SQL Server types")).toBe("mysql-sqlite-and-sql-server-types")
  })
})

describe("the codemod job of CI", () => {
  const { jobs } = parse(read(".github/workflows/ci.yml")) as {
    jobs: Record<
      string,
      {
        needs: string
        strategy?: unknown
        steps: { uses?: string; run?: string; with?: Record<string, unknown> }[]
      }
    >
  }
  const job = jobs.codemod!

  it("runs it on the fixture and on every example, against the packed file", () => {
    expect(job.needs).toBe("pack")
    expect(job.strategy).toBeUndefined()
    const script = job.steps.at(-1)!.run!
    expect(script).toContain(
      "for project in shop aws-lambda casl-integration express fastify nextjs nitro nuxt; do",
    )
    expect(script).toContain(
      'node scripts/codemod/run.mjs "$project" sumak-*.tgz codemod-package/*.tgz || code=$?',
    )
  })

  it("also runs it on the oldest Node the package asks for", () => {
    const run = job.steps.findIndex(
      (step) => step.run === "node scripts/codemod/run.mjs shop sumak-*.tgz codemod-package/*.tgz",
    )
    expect(run).toBeGreaterThan(0)
    const oldest = `${own.engines.node.replace(">=", "")}.0`
    expect(job.steps[run - 1]!.with).toEqual({ "node-version": oldest })
    expect(job.steps[run + 1]!.with).toEqual({ "node-version": "24" })
  })

  it("runs every project, names each that failed, and then fails", () => {
    const script = job.steps.at(-1)!.run!
    expect(script).toContain('echo "::error::codemod: $project failed"')
    expect(script.slice(script.lastIndexOf("done\n"))).toContain("exit 1")
    expect(script.match(/\bexit\b/g)).toHaveLength(1)
  })

  it("has the tag the examples are taken from", () => {
    const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
    expect(checkout!.with!["fetch-depth"]).toBe(0)
  })
})
