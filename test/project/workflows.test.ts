import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

interface Step {
  readonly name?: string
  readonly uses?: string
  readonly run?: string
  readonly with?: Record<string, unknown>
}

interface Job {
  readonly uses?: string
  readonly needs?: string | string[]
  readonly environment?: string
  readonly permissions?: Record<string, string>
  readonly strategy?: { matrix: Record<string, unknown> & { include?: Record<string, string>[] } }
  readonly services?: Record<string, { image: string }>
  readonly steps?: Step[]
}

interface Workflow {
  readonly on: Record<string, unknown>
  readonly permissions: Record<string, string>
  readonly jobs: Record<string, Job>
}

const dir = ".github/workflows"
const sources = new Map(
  readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8")] as const),
)
const load = (name: string) => parse(sources.get(name)!) as Workflow
const ci = load("ci.yml")
const release = load("release.yml")
const all = [...sources.keys()].map((name) => [name, load(name)] as const)
const steps = (job: Job) => job.steps ?? []
const commands = (job: Job) => steps(job).map((step) => step.run ?? "")

describe.each(all)("%s", (name, workflow) => {
  it("reads the repository and nothing more by default", () => {
    expect(workflow.permissions).toEqual({ contents: "read" })
  })

  it("pins every action to a commit", () => {
    const uses = Object.values(workflow.jobs).flatMap((job) => [
      ...(job.uses ? [job.uses] : []),
      ...steps(job).flatMap((step) => (step.uses ? [step.uses] : [])),
    ])
    expect(uses.length).toBeGreaterThan(0)
    const loose = uses.filter((use) => !use.startsWith("$/") && !/@[0-9a-f]{40}$/.test(use))
    expect(loose).toEqual([])
    const lines = sources.get(name)!.match(/uses: .*@[0-9a-f]{40}.*/g) ?? []
    for (const line of lines) expect(line).toMatch(/ # v\d+\.\d+\.\d+$/)
  })

  it("keeps the token out of every checkout", () => {
    const checkouts = Object.values(workflow.jobs)
      .flatMap(steps)
      .filter((step) => step.uses?.startsWith("actions/checkout@"))
    for (const step of checkouts) expect(step.with?.["persist-credentials"]).toBe(false)
  })

  it("gives the npm token to no step but the publish one", () => {
    const holders = Object.entries(workflow.jobs).filter(([, job]) =>
      /NODE_AUTH_TOKEN|NPM_TOKEN/.test(JSON.stringify(job)),
    )
    expect(holders.map(([job]) => job)).toEqual(name === "release.yml" ? ["publish"] : [])
  })
})

describe("the release", () => {
  it("runs the whole CI workflow on the tagged commit before it publishes", () => {
    expect(ci.on).toHaveProperty("workflow_call")
    expect(release.jobs.ci!.uses).toBe("$/.github/workflows/ci.yml")
    expect(release.jobs.publish!.needs).toBe("ci")
    expect(release.jobs.notes!.needs).toBe("publish")
  })

  it("only the publish job can ask for an identity, in the npm environment", () => {
    const holders = all.flatMap(([, workflow]) =>
      Object.entries(workflow.jobs)
        .filter(([, job]) => job.permissions?.["id-token"] !== undefined)
        .map(([job]) => job),
    )
    expect(holders).toEqual(["publish"])
    expect(release.jobs.publish!.permissions).toEqual({ "id-token": "write" })
    expect(release.jobs.publish!.environment).toBe("npm")
  })

  it("only the notes job can write to the repository", () => {
    const writers = all.flatMap(([, workflow]) =>
      Object.entries(workflow.jobs)
        .filter(([, job]) => job.permissions?.contents === "write")
        .map(([job]) => job),
    )
    expect(writers).toEqual(["notes"])
  })

  it("publishes the packed file and installs and builds nothing", () => {
    const script = commands(release.jobs.publish!).join("\n")
    expect(script).toContain('npm publish "./sumak-${GITHUB_REF_NAME#v}.tgz"')
    expect(script).not.toMatch(/\b(?:install|ci|build|bun|npx|pack)\b/)
    const uses = steps(release.jobs.publish!).map((step) => step.uses?.split("@")[0])
    expect(uses).not.toContain("actions/checkout")
    expect(uses).toContain("actions/download-artifact")
  })
})

describe("CI", () => {
  const matrix = (job: string) => ci.jobs[job]!.strategy!.matrix
  const cells = (job: string) => matrix(job).include!

  it("packs once and tests that file", () => {
    const packers = Object.entries(ci.jobs).filter(([, job]) =>
      commands(job).some((run) => /\bnpm pack\b/.test(run)),
    )
    expect(packers.map(([name]) => name)).toEqual(["pack"])
    const script = commands(ci.jobs.pack!).join("\n")
    expect(script.match(/\bnpm pack\b/g)).toHaveLength(1)
    expect(script).toContain("publint --strict sumak-*.tgz")
    expect(script).toContain("attw sumak-*.tgz --profile esm-only")
    expect(script).toContain("test/package/")
    for (const job of ["smoke", "workerd", "cli"]) {
      expect(ci.jobs[job]!.needs, job).toBe("pack")
      expect(commands(ci.jobs[job]!).at(-1), job).toContain("sumak-*.tgz")
    }
  })

  it("covers each supported runtime at its oldest and newest version", () => {
    const found = cells("smoke").map((cell) => [cell.cell, cell.version].filter(Boolean).join(" "))
    expect(found).toEqual([
      "node 22.12",
      "node 24",
      "node 26",
      "bun 1.3.0",
      "bun latest",
      "deno 2.0.0",
      "deno latest",
      "typescript@5.9",
      "typescript@7.0",
      "typescript@7",
    ])
  })

  it("runs the CLI on each system, and as each package manager installs it", () => {
    expect(matrix("cli").os).toEqual(["windows-latest", "macos-latest"])
    const script = commands(ci.jobs.cli!).join("\n")
    expect(script).toContain("vitest run test/cli/")
    expect(script).toContain("run.mjs cli-npm sumak-*.tgz")

    const installs = ci.jobs["cli-installs"]!
    expect(commands(installs).at(-1)).toContain(
      "for cell in cli-configs cli-npm cli-pnpm cli-yarn cli-bun cli-deno; do",
    )
    const node = steps(installs).find((s) => s.uses?.startsWith("actions/setup-node@"))
    expect(node!.with?.["node-version"]).toBe("22.18")
  })

  it("covers each supported database version", () => {
    expect(matrix("live-postgres").postgres).toEqual(["15", "16", "17", "18", "19"])
    expect(matrix("live-mariadb").mariadb).toEqual(["10.11", "11.4", "11.8", "12.3"])
    expect(new Set(cells("live-servers").map((c) => c.mysql))).toEqual(new Set(["8.4", "9.7"]))
    expect(cells("live-servers").map((c) => c.mssql)).toEqual(["2019", "2022", "2025"])
    expect(cells("live-sqlite").map((c) => c.sqlite)).toEqual(["3.45.0", "bundled"])
  })

  it("uses no image tag that can move to another major", () => {
    const images = Object.values(ci.jobs)
      .flatMap((job) => Object.values(job.services ?? {}))
      .map((service) => service.image.split(":").pop()!)
    expect(images.length).toBeGreaterThan(3)
    for (const tag of images)
      expect(tag).toMatch(/^(?:pg)?(?:\d+(?:\.\d+)?|\$\{\{ matrix\.\w+ \}\})(?:-latest)?$/)
  })

  it("asserts the server's version before any other suite", () => {
    for (const name of ["live-servers", "live-postgres", "live-mariadb", "live-sqlite"]) {
      const suites = commands(ci.jobs[name]!).filter((run) => run.includes("vitest run"))
      expect(suites[0], name).toBe("bunx vitest run test/integration/server-version.test.ts")
      expect(suites.length, name).toBeGreaterThan(1)
    }
  })

  it("runs only test files that exist", () => {
    const named = [...sources.get("ci.yml")!.matchAll(/test\/[\w./-]+\.test\.ts/g)].map((m) => m[0])
    expect(named.length).toBeGreaterThan(20)
    expect(named.filter((file) => !existsSync(file))).toEqual([])
  })

  it("checks the documentation against the build", () => {
    const script = commands(ci.jobs.build!)
    expect(script).toContain("bun run test:docs")
    expect(script.indexOf("bun run test:docs")).toBeGreaterThan(script.indexOf("bun run build"))
  })

  it("gates the type and size budgets and audits the workflows", () => {
    expect(commands(ci.jobs.build!)).toEqual(
      expect.arrayContaining(["bun run types:budget", "bun run size"]),
    )
    expect(
      steps(ci.jobs.zizmor!).some((s) => s.uses?.startsWith("zizmorcore/zizmor-action@")),
    ).toBe(true)
  })
})

describe("dependabot.yml", () => {
  it("updates bun packages and actions every week", () => {
    const { updates } = parse(readFileSync(".github/dependabot.yml", "utf8")) as {
      updates: { "package-ecosystem": string; schedule: { interval: string } }[]
    }
    expect(updates.map((u) => [u["package-ecosystem"], u.schedule.interval])).toEqual([
      ["bun", "weekly"],
      ["github-actions", "weekly"],
    ])
  })
})
