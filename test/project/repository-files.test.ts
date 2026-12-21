import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

const read = (path: string) => readFileSync(path, "utf8")
const ADVISORY = "https://github.com/productdevbook/sumak/security/advisories/new"
const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> }

describe("SECURITY.md", () => {
  const policy = read("SECURITY.md")

  it("says where to report and when an answer comes", () => {
    expect(policy).toContain(ADVISORY)
    expect(policy).toContain("within 7 days")
    expect(policy).toContain("within 30 days")
  })

  it("lists the supported versions, the scope and what is out of it", () => {
    for (const text of [
      "the latest minor, and the last minor of the previous major for 12 months",
      "SQL injection through the typed API",
      "`multiTenant`, `caslAuthz` or `softDelete`",
      "leaves the parameter array and becomes SQL text",
      "redacted log",
      "release pipeline",
      "`sql.unsafe` and `unsafeSqlFn` given untrusted text",
    ]) {
      expect(policy).toContain(text)
    }
  })
})

describe("CONTRIBUTING.md", () => {
  const guide = read("CONTRIBUTING.md")
  const named = [...guide.matchAll(/\bbun run ([\w:-]+)/g)].map((match) => match[1]!)

  it("names only scripts package.json has", () => {
    expect(named.filter((name) => !(name in scripts))).toEqual([])
  })

  it("lists the commands a contributor needs", () => {
    expect(guide).toContain("bun install")
    expect(named).toEqual(expect.arrayContaining(["lint", "typecheck", "test", "build", "api"]))
  })
})

describe(".github", () => {
  it("the bug form requires what a report needs", () => {
    const form = parse(read(".github/ISSUE_TEMPLATE/bug.yml")) as {
      body: { id?: string; validations?: { required?: boolean } }[]
    }
    const required = form.body.filter((field) => field.validations?.required).map((f) => f.id)
    expect(required).toEqual(["sumak", "typescript", "dialect", "runtime", "reproduction"])
  })

  it("the issue chooser links the advisory page", () => {
    const config = parse(read(".github/ISSUE_TEMPLATE/config.yml")) as {
      contact_links: { url: string }[]
    }
    expect(config.contact_links.map((link) => link.url)).toContain(ADVISORY)
  })

  it("every path has the same owner", () => {
    const rules = read(".github/CODEOWNERS").trim().split("\n")
    expect(rules[0]).toBe("* @productdevbook")
    for (const rule of rules) expect(rule).toMatch(/^\S+ @productdevbook$/)
  })
})
