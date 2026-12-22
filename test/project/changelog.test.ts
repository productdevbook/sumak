import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  anchorsOf,
  commitProblems,
  insertSection,
  renderSection,
  sectionFor,
} from "../../scripts/changelog.ts"

const read = (path: string) => readFileSync(path, "utf8")
const guide = anchorsOf(read("MIGRATION.md"))
const GUIDE = "# Migrating\n\n## 0.1 to 0.2\n\n### Removed names\n\n### Limits\n"
const anchors = anchorsOf(GUIDE)
const LINK = "https://github.com/productdevbook/sumak"

describe("anchorsOf", () => {
  it("gives the anchors GitHub gives", () => {
    const text = [
      "## 0.7 to 0.8",
      "### Statements that lose data need --yes",
      "#### The schema is `defineSchema(...)`, and `tables` is gone",
      "### Plugins",
      "### Plugins",
      '<a id="function-names"></a>',
      "```bash",
      "# a comment",
      "```",
      "### A [linked](./x.md) one",
    ].join("\n")
    expect([...anchorsOf(text).keys()]).toEqual([
      "07-to-08",
      "statements-that-lose-data-need---yes",
      "the-schema-is-defineschema-and-tables-is-gone",
      "plugins",
      "plugins-1",
      "function-names",
      "a-linked-one",
    ])
  })

  it("knows every anchor MIGRATION.md links in itself", () => {
    const linked = [...read("MIGRATION.md").matchAll(/\]\(#([^)]+)\)/g)].map((match) => match[1]!)
    expect(linked.length).toBeGreaterThan(50)
    expect(linked.filter((anchor) => !guide.has(anchor))).toEqual([])
  })
})

describe("commitProblems", () => {
  const problems = (subject: string, body: string) => commitProblems({ subject, body }, anchors)

  it("accepts a breaking change with a body and a known anchor", () => {
    expect(problems("feat!: a", "What changes.\n\nMigration: #removed-names")).toEqual([])
    expect(problems("refactor(cli)!: a", "Text\r\n\r\nMigration: #limits\r\n")).toEqual([])
  })

  it("accepts several anchors, and names the one that does not exist", () => {
    const body = "Text\n\nMigration: #limits\nMigration: #gone"
    expect(problems("fix!: a", body)).toEqual([
      "fix!: a: `Migration: #gone` names no heading of MIGRATION.md",
    ])
  })

  it.each([
    ["nothing", ""],
    ["trailers", "Migration: #limits\n\nCo-Authored-By: A <a@example.com>"],
    ["a template comment", "<!-- say what\nchanges -->\nMigration: #limits"],
  ])("refuses a body of %s", (_what, body) => {
    expect(problems("feat!: a", body)).toContain(
      "feat!: a: a breaking change needs a body that says what changes",
    )
  })

  it.each(["Text", "Text\n\nMigration: limits", "Text\n\nMigration:", "See Migration: #limits"])(
    "refuses %j for its anchor",
    (body) => {
      expect(problems("feat!: a", body)).toHaveLength(1)
    },
  )

  it("asks nothing of any other commit, as those of dependabot", () => {
    const body = "Bumps vitest.\n\nBREAKING CHANGE: feat!: something\nMigration: #nowhere"
    for (const subject of [
      "build(deps-dev): bump vitest from 5.1.2 to 6.0.0 in the dev-dependencies group",
      "Bump actions/checkout from 7.0.1 to 8.0.0",
      "chore(deps): bump the actions group with 2 updates",
      "feat: a",
      'Revert "feat!: a"',
    ])
      expect(problems(subject, body), subject).toEqual([])
  })
})

describe("renderSection", () => {
  const commit = (subject: string, body = "") => ({ hash: "0123456789abcdef", subject, body })

  it("lists breaking changes, features and fixes with their numbers", () => {
    const commits = [
      commit("feat(cli): a list (#4)"),
      commit(
        "fix!: names are checked (#3)",
        "Text\n\nMigration: #removed-names\nMigration: #limits",
      ),
      commit("docs: a page (#2)"),
      commit("fix: Promise<T> and *, not `a<b>`"),
    ]
    expect(renderSection({ version: "0.2.0", date: "2026-01-02", commits }, anchors)).toBe(
      `## 0.2.0 (2026-01-02)

### Breaking

- names are checked ([#3](${LINK}/pull/3)). Migrate: [Removed names](MIGRATION.md#removed-names), [Limits](MIGRATION.md#limits)

### Features

- cli: a list ([#4](${LINK}/pull/4))

### Fixes

- Promise\\<T> and \\*, not \`a<b>\` ([0123456](${LINK}/commit/0123456789abcdef))
`,
    )
  })

  it("links the guide of the version for a commit from before the trailer", () => {
    const release = { version: "0.2.1", date: "2026-01-02", commits: [commit("feat!: a (#1)")] }
    expect(renderSection(release, anchors, true)).toContain(
      "Migrate: [0.1 to 0.2](MIGRATION.md#01-to-02)",
    )
  })

  it("says so when a release has none of them", () => {
    const release = { version: "0.2.1", date: "2026-01-02", commits: [commit("chore: a")] }
    expect(renderSection(release, anchors)).toBe(
      "## 0.2.1 (2026-01-02)\n\nNo breaking changes, features or fixes.\n",
    )
  })
})

describe("insertSection", () => {
  it("puts a new version on top and replaces one that is there", () => {
    const first = insertSection("", "## 0.1.0 (2026-01-01)\n\n- a\n")
    const second = insertSection(first, "## 0.2.0 (2026-01-02)\n\n- b\n")
    expect(second.indexOf("## 0.2.0")).toBeLessThan(second.indexOf("## 0.1.0"))
    const again = insertSection(second, "## 0.2.0 (2026-01-03)\n\n- c\n")
    expect(again.match(/^## /gm)).toHaveLength(2)
    expect(sectionFor(again, "0.2.0")).toContain("- c")
    expect(sectionFor(again, "0.1.0")).toContain("- a")
    expect(sectionFor(again, "0.3.0")).toBeUndefined()
  })
})

describe("CHANGELOG.md", () => {
  const changelog = read("CHANGELOG.md")
  const versions = [...changelog.matchAll(/^## (\S+) \(\d{4}-\d\d-\d\d\)$/gm)].map((m) => m[1]!)

  it("starts with the version of package.json and goes back to 0.3.0", () => {
    expect(versions[0]).toBe((JSON.parse(read("package.json")) as { version: string }).version)
    expect(versions.slice(versions.indexOf("0.8.0"))).toEqual([
      "0.8.0",
      "0.7.0",
      "0.6.1",
      "0.6.0",
      "0.5.1",
      "0.5.0",
      "0.4.1",
      "0.4.0",
      "0.3.0",
    ])
  })

  it.each([
    ["0.4.0", [243, 244, 245, 246, 247, 248]],
    ["0.6.0", [269]],
  ])("lists what %s broke in a commit without a !", (version, numbers) => {
    const parts = sectionFor(changelog, version)!.split(/^(?=### )/m)
    const breaking = parts.find((part) => part.startsWith("### Breaking"))!
    const others = parts.filter((part) => part !== breaking).join("")
    for (const number of numbers) {
      expect(breaking).toContain(`[#${number}]`)
      expect(others).not.toContain(`[#${number}]`)
    }
  })

  it("says that 1.0.0-rc.1 is not on npm", () => {
    expect(sectionFor(changelog, "1.0.0-rc.1")).toContain("\n\nTagged, and not published to npm.\n")
  })

  it("links a heading of MIGRATION.md from every breaking change", () => {
    const breaking = changelog
      .split(/^(?=##)/m)
      .filter((part) => part.startsWith("### Breaking"))
      .flatMap((part) => part.split("\n").filter((line) => line.startsWith("- ")))
    expect(breaking.length).toBeGreaterThan(20)
    for (const line of breaking) {
      const linked = [...line.matchAll(/\]\(MIGRATION\.md#([^)]+)\)/g)].map((match) => match[1]!)
      expect(linked.length, line).toBeGreaterThan(0)
      expect(
        linked.filter((anchor) => !guide.has(anchor)),
        line,
      ).toEqual([])
    }
  })
})

describe("scripts/changelog.ts", () => {
  let dir: string

  const run = (command: string, args: string[], env: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(command, args, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, ...env },
    })
    return { status, stdout, stderr }
  }
  const git = (...args: string[]) => {
    const identity = ["-c", "user.name=a", "-c", "user.email=a@example.com"]
    const result = run("git", [...identity, "-c", "commit.gpgsign=false", ...args])
    expect(result.status, result.stderr).toBe(0)
  }
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const commit = (message: string) => git("commit", "--allow-empty", "-m", message)
  const version = (value: string) => put("package.json", JSON.stringify({ version: value }))
  const changelog = (...args: string[]) =>
    run(process.execPath, [resolve("scripts/changelog.ts"), ...args])
  const release = (value: string) => {
    git("add", ".")
    commit(`chore: release v${value}`)
    git("tag", `v${value}`)
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sumak-changelog-"))
    git("init", "-q")
    put("MIGRATION.md", GUIDE)
    version("0.1.0")
    release("0.1.0")
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("writes the section of the version in package.json before the release commit", () => {
    commit("feat: one (#1)")
    commit("feat!: two (#2)\n\nText.\n\nMigration: #limits")
    version("0.2.0")
    expect(changelog()).toMatchObject({ status: 0, stderr: "" })
    const text = read(join(dir, "CHANGELOG.md"))
    expect(text).toMatch(/^## 0\.2\.0 \(\d{4}-\d\d-\d\d\)$/m)
    expect(text).toContain(`- one ([#1](${LINK}/pull/1))`)
    expect(text).toContain(`- two ([#2](${LINK}/pull/2)). Migrate: [Limits](MIGRATION.md#limits)`)
    expect(changelog().status).toBe(0)
    expect(read(join(dir, "CHANGELOG.md"))).toBe(text)

    release("0.2.0")
    const notes = changelog("--release", "v0.2.0")
    expect(notes).toMatchObject({ status: 0, stderr: "" })
    expect(notes.stdout).toMatch(/^### Breaking\n/)
    expect(notes.stdout).toContain(`[Limits](${LINK}/blob/v0.2.0/MIGRATION.md#limits)`)
  })

  it("reads only the commits since the last tag", () => {
    commit("feat!: old")
    git("tag", "v0.1.1")
    commit("fix: new (#3)")
    version("0.1.2")
    expect(changelog("--check").status).toBe(0)
    expect(changelog().status).toBe(0)
    expect(read(join(dir, "CHANGELOG.md"))).not.toContain("old")
  })

  it("repeats the changes of the prereleases in the final version", () => {
    commit("feat!: one (#1)\n\nText.\n\nMigration: #limits")
    version("0.2.0-rc.1")
    expect(changelog().status).toBe(0)
    release("0.2.0-rc.1")
    commit("fix: two (#2)")
    version("0.2.0-rc.2")
    expect(changelog().status).toBe(0)
    release("0.2.0-rc.2")
    const candidate = changelog("--release", "v0.2.0-rc.2").stdout
    expect(candidate).toContain("- two")
    expect(candidate).not.toContain("- one")

    version("0.2.0")
    expect(changelog().status).toBe(0)
    release("0.2.0")
    const final = changelog("--release", "v0.2.0").stdout
    expect(final).toContain("### Breaking\n\n- one")
    expect(final).toContain("### Fixes\n\n- two")
  })

  it("stops on a breaking commit without a trailer and writes nothing", () => {
    commit("feat!: two (#2)\n\nText.")
    version("0.2.0")
    for (const args of [[], ["--check"]]) {
      const { status, stderr } = changelog(...args)
      expect(status).toBe(1)
      expect(stderr).toContain("feat!: two (#2): a breaking change needs the trailer")
    }
    expect(run("git", ["status", "--short"]).stdout).not.toContain("CHANGELOG.md")
    git("tag", "v0.2.0")
    expect(changelog("--release", "v0.2.0")).toMatchObject({ status: 1, stdout: "" })
  })

  it("stops when the version is released, and when a tag has no section", () => {
    expect(changelog()).toMatchObject({
      status: 1,
      stderr: "v0.1.0 is released: raise the version in package.json first\n",
    })
    commit("fix: a (#1)")
    git("tag", "v0.1.1")
    expect(changelog("--release", "v0.1.1")).toMatchObject({
      status: 1,
      stderr: "CHANGELOG.md has no section for v0.1.1\n",
    })
  })

  it("refuses an option it does not have", () => {
    expect(changelog("--chek")).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("usage: "),
    })
  })

  it("checks the title and description of a pull request", () => {
    const check = (PR_TITLE: string, PR_BODY: string) =>
      run(process.execPath, [resolve("scripts/changelog.ts"), "--pull-request"], {
        PR_TITLE,
        PR_BODY,
      })
    expect(check("feat!: a", "Text.\r\n\r\nMigration: #limits").status).toBe(0)
    expect(check("build(deps): bump a from 1 to 2", "").status).toBe(0)
    expect(check("feat!: a", "").status).toBe(1)
    expect(check("feat!: a", "Text.\n\nMigration: #gone")).toMatchObject({
      status: 1,
      stderr: "feat!: a: `Migration: #gone` names no heading of MIGRATION.md\n",
    })
  })

  describe(".github/scripts/sql-output.mjs", () => {
    const merge = (path: string) => {
      git("checkout", "-q", "-b", "change")
      put(path, "x")
      git("add", ".")
      commit("feat: a")
      git("checkout", "-q", "-")
      commit("fix: b")
      git("merge", "-q", "--no-ff", "-m", "merge", "change")
    }
    const check = (...labels: string[]) =>
      run(process.execPath, [resolve(".github/scripts/sql-output.mjs")], {
        LABELS: JSON.stringify(labels),
      })

    it("fails a change of the snapshots until it has the label", () => {
      merge("bench/__snapshots__/a.snap")
      const { status, stderr } = check("bug")
      expect(status).toBe(1)
      expect(stderr).toContain("bench/__snapshots__/a.snap")
      expect(check("bug", "sql-output").status).toBe(0)
    })

    it("asks nothing of any other change", () => {
      merge("bench/a.ts")
      expect(check().status).toBe(0)
    })
  })
})
