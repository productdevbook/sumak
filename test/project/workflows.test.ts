import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

interface Step {
  readonly name?: string
  readonly uses?: string
  readonly run?: string
  readonly env?: Record<string, string>
  readonly if?: string
  readonly with?: Record<string, unknown>
}

interface Job {
  readonly uses?: string
  readonly if?: string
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
const pullRequest = load("pull-request.yml")
const pages = load("pages.yml")
const bench = load("bench.yml")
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

  it("gives the npm token to no job but the publish ones", () => {
    const holders = Object.entries(workflow.jobs).filter(([, job]) =>
      /NODE_AUTH_TOKEN|NPM_TOKEN/.test(JSON.stringify(job)),
    )
    expect(holders.map(([job]) => job)).toEqual(
      name === "release.yml" ? ["publish", "publish-codemod"] : [],
    )
  })
})

describe("the release", () => {
  it("runs the whole CI workflow on the tagged commit before it publishes", () => {
    expect(ci.on).toHaveProperty("workflow_call")
    expect(release.jobs.ci!.uses).toBe("$/.github/workflows/ci.yml")
    expect(release.jobs.publish!.needs).toEqual(["ci", "changelog"])
    expect(release.jobs.notes!.needs).toBe("publish")
  })

  it("checks the changelog before it publishes and makes the notes from it", () => {
    const check = 'node scripts/changelog.ts --release "$GITHUB_REF_NAME"'
    for (const job of [release.jobs.changelog!, release.jobs.notes!]) {
      expect(commands(job).some((run) => run.includes(check))).toBe(true)
      const checkout = steps(job).find((step) => step.uses?.startsWith("actions/checkout@"))
      expect(checkout!.with?.["fetch-depth"]).toBe(0)
    }
    expect(commands(release.jobs.notes!).join("\n")).toContain("gh release create")
  })

  it("bun run release checks first and writes the section before the commit", () => {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
      scripts: Record<string, string>
    }
    expect(scripts.changelog).toBe("node scripts/changelog.ts")
    expect(scripts.release).toMatch(/^bun run changelog --check && /)
    expect(scripts.release).toMatch(/bumpp .*--commit .*--execute 'bun run changelog'$/)
  })

  it("only the publish jobs and the Pages job can ask for an identity, each in its environment", () => {
    const holders = all.flatMap(([, workflow]) =>
      Object.entries(workflow.jobs)
        .filter(([, job]) => job.permissions?.["id-token"] !== undefined)
        .map(([job]) => job),
    )
    expect(holders.toSorted()).toEqual(["deploy", "publish", "publish-codemod"])
    expect(pages.jobs.deploy!.environment).toBe("github-pages")
    for (const job of [release.jobs.publish!, release.jobs["publish-codemod"]!]) {
      expect(job.permissions).toEqual({ "id-token": "write" })
      expect(job.environment).toBe("npm")
    }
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

describe("the release of the codemod", () => {
  const job = release.jobs["publish-codemod"]!
  const script = commands(job).join("\n")

  it("comes after the one of sumak, and nothing waits for it", () => {
    expect(job.needs).toBe("publish")
    for (const [name, other] of Object.entries(release.jobs))
      expect([other.needs ?? []].flat(), name).not.toContain("publish-codemod")
  })

  it("publishes the file CI tested, with the dist-tag of sumak and provenance", () => {
    const upload = steps(ci.jobs.codemod!).find((s) =>
      s.uses?.startsWith("actions/upload-artifact@"),
    )
    const download = steps(job).find((s) => s.uses?.startsWith("actions/download-artifact@"))
    expect(upload!.with!.name).toBe("codemod")
    expect(download!.with!.name).toBe("codemod")
    const tag = /case "\$GITHUB_REF_NAME" in[^]*?esac/
    expect(script.match(tag)![0]).toBe(commands(release.jobs.publish!).join("\n").match(tag)![0])
    expect(script).toContain('npm publish "./$file" --provenance --access public --tag "$tag"')
    expect(steps(job).map((s) => s.uses?.split("@")[0])).not.toContain("actions/checkout")
    expect(script).not.toMatch(/\bnpm (?:install|ci|pack|run)\b|\b(?:bun|npx)\b/)
  })

  it("skips a version npm has, and fails when npm does not answer", () => {
    const look = script.indexOf('npm view "sumak-codemod@$version" version')
    expect(look).toBeGreaterThan(-1)
    expect(look).toBeLessThan(script.indexOf("npm publish"))
    expect(script).toContain('if [ -n "$found" ]')
    expect(script).toContain('elif ! grep -q E404 "$RUNNER_TEMP/view.log"')
    expect(script.match(/\bexit [01]\b/g)).toEqual(["exit 0", "exit 1", "exit 0"])
  })

  it("skips with a notice while the package is not on npm and no token is set", () => {
    const skip = script.slice(script.indexOf('elif [ -z "$NODE_AUTH_TOKEN" ] &&'))
    expect(skip).toMatch(
      /^elif .* &&\s+! npm view sumak-codemod name .* &&\s+grep -q E404 .*; then\s+echo "::notice::.*"\s+exit 0\s+fi\s+npm publish /,
    )
  })
})

describe("the Pages workflow", () => {
  const { build, deploy } = pages.jobs as { build: Job; deploy: Job }

  it("runs on main only", () => {
    expect(Object.keys(pages.on).toSorted()).toEqual(["push", "workflow_dispatch"])
    expect(pages.on.push).toEqual({ branches: ["main"] })
    expect(build.if).toBe("github.ref == 'refs/heads/main'")
  })

  it("does nothing, and does not fail, while Pages is off or has another source", () => {
    const [look, ...rest] = steps(build)
    expect(look!.run).toContain('gh api "repos/$GITHUB_REPOSITORY/pages"')
    expect(look!.run).toContain("HTTP 404")
    for (const step of rest) expect(step.if).toBe("steps.pages.outputs.source == 'workflow'")
    expect(deploy.if).toBe("needs.build.outputs.source == 'workflow'")
    expect(deploy.needs).toBe("build")
  })

  it("deploys with no other permission and runs no script there", () => {
    expect(deploy.permissions).toEqual({ pages: "write", "id-token": "write" })
    expect(steps(deploy).map((step) => step.uses?.split("@")[0])).toEqual(["actions/deploy-pages"])
    expect(build.permissions).toEqual({ contents: "read", pages: "read" })
  })
})

describe("CI", () => {
  const matrix = (job: string) => ci.jobs[job]!.strategy!.matrix
  const cells = (job: string) => matrix(job).include!

  it("packs once and tests that file", () => {
    const packers = Object.entries(ci.jobs).filter(([, job]) =>
      commands(job).some((run) => /\bnpm pack\b/.test(run)),
    )
    expect(packers.map(([name]) => name)).toEqual(["pack", "codemod"])
    expect(
      commands(ci.jobs.codemod!)
        .join("\n")
        .match(/\bnpm pack\b.*/g),
    ).toEqual(["npm pack ./packages/codemod --pack-destination codemod-package"])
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
      "node 24.0.0",
      "node 24",
      "node 26",
      "bun 1.3.0",
      "bun latest",
      "deno 2.0.0",
      "deno latest",
      "typescript@5.9",
      "typescript@7.0",
      "typescript@7",
      "quickstart",
    ])
  })

  it("starts at the oldest Node of package.json", () => {
    const { engines } = JSON.parse(readFileSync("package.json", "utf8")) as {
      engines: { node: string }
    }
    const oldest = `${engines.node.replace(">=", "")}.0.0`
    expect(cells("smoke")[0]).toEqual({ cell: "node", version: oldest })
    expect(cells("drivers").map((cell) => cell.node)).toEqual([oldest, "24"])
    const node = steps(ci.jobs["cli-installs"]!).find((s) =>
      s.uses?.startsWith("actions/setup-node@"),
    )
    expect(node!.with?.["node-version"]).toBe(oldest)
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
  })

  it("the docs name the package managers the CLI is installed with, and Deno runs npm:sumak", () => {
    const docs = readFileSync("docs/cli.md", "utf8")
    const section = docs.split("\n## Installing\n")[1]!.split("\n## ")[0]!
    const listed = [...section.matchAll(/^\| [^|]+ \| `([^`]+)`/gm)].map((m) => m[1]!)
    const cellOf: Record<string, string> = {
      npx: "cli-npm",
      pnpm: "cli-pnpm",
      yarn: "cli-yarn",
      bunx: "cli-bun",
      deno: "cli-deno",
    }
    const run = commands(ci.jobs["cli-installs"]!).at(-1)!
    const tested = [...run.matchAll(/\bcli-(?!configs)\w+/g)].map((m) => m[0])
    expect(listed.map((command) => cellOf[command.split(" ")[0]!])).toEqual(tested)
    expect(readFileSync("scripts/smoke/run.mjs", "utf8")).toContain(
      'cli("deno", "run", "-A", "--node-modules-dir=manual", "npm:sumak")',
    )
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
      expect(tag).toMatch(
        /^(?:pg)?(?:\d+(?:\.\d+)?|\$\{\{ matrix\.\w+ \}\})(?:-latest|-\d+\.\d+)?$/,
      )
  })

  it("asserts the server's version before any other suite", () => {
    for (const name of [
      "live-servers",
      "live-postgres",
      "live-postgis",
      "live-mariadb",
      "live-sqlite",
    ]) {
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
    expect(script).toContain("bun run docs:check")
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

describe("the benchmark", () => {
  const job = bench.jobs.bench!
  const script = commands(job).join("\n")

  it("runs by hand and on a pull request with the label bench", () => {
    expect(Object.keys(bench.on).toSorted()).toEqual(["pull_request", "workflow_dispatch"])
    const { types } = bench.on.pull_request as { types: string[] }
    expect(types).toEqual(["labeled", "synchronize"])
    expect(job.if).toContain("github.event_name == 'workflow_dispatch'")
    expect(job.if).toContain("github.event.label.name == 'bench'")
    expect(job.if).toContain("contains(github.event.pull_request.labels.*.name, 'bench')")
  })

  it("builds the base and the head and measures both in one job", () => {
    expect(Object.keys(bench.jobs)).toEqual(["bench"])
    expect(script.match(/bun run build/g)).toHaveLength(2)
    expect(script).toContain('git worktree add --detach "$RUNNER_TEMP/base"')
    expect(script).toContain('node bench/measure.ts --base "$RUNNER_TEMP/base"')
    expect(script).toContain('--summary "$GITHUB_STEP_SUMMARY"')
  })

  it("profiles the head in every run", () => {
    expect(script).toMatch(/node bench\/measure\.ts .*--profile$/m)
  })

  it("keeps the results, the report and the profiles, also of a run in which a scenario threw", () => {
    const upload = steps(job).at(-1)!
    expect(upload.uses).toMatch(/^actions\/upload-artifact@/)
    expect(upload.if).toBe("${{ !cancelled() }}")
    expect(script).toContain(`--out ${upload.with!.path as string}`)
  })

  it("puts no expression into a script", () => {
    expect(script).not.toContain("${{")
  })

  it("no other workflow waits for it or measures", () => {
    for (const [name, source] of sources)
      if (name !== "bench.yml") expect(source, name).not.toMatch(/bench\.yml|bench\/measure/)
  })
})

describe("the pull request checks", () => {
  it("run again when the title, the description or a label changes", () => {
    const { types } = pullRequest.on.pull_request as { types: string[] }
    expect(types).toEqual(["opened", "reopened", "synchronize", "edited", "labeled", "unlabeled"])
  })

  it("read the text of the pull request from the environment", () => {
    for (const job of Object.values(pullRequest.jobs))
      for (const run of commands(job)) expect(run).not.toContain("${{")
    const check = steps(pullRequest.jobs.changelog!).at(-1)!
    expect(check.run).toBe("node scripts/changelog.ts --pull-request")
    expect(check.env).toEqual({
      PR_TITLE: "${{ github.event.pull_request.title }}",
      PR_BODY: "${{ github.event.pull_request.body }}",
    })
  })

  it("compare the merge of the pull request with its base for the label", () => {
    const [checkout, check] = steps(pullRequest.jobs["sql-output"]!)
    expect(checkout!.with?.["fetch-depth"]).toBe(2)
    expect(check!.run).toBe("node .github/scripts/sql-output.mjs")
    expect(check!.env).toEqual({
      LABELS: "${{ toJSON(github.event.pull_request.labels.*.name) }}",
    })
  })
})

describe("dependabot.yml", () => {
  it("updates bun packages and actions every week", () => {
    const { updates } = parse(readFileSync(".github/dependabot.yml", "utf8")) as {
      updates: {
        "package-ecosystem": string
        directories?: string[]
        schedule: { interval: string }
      }[]
    }
    expect(updates.map((u) => [u["package-ecosystem"], u.schedule.interval])).toEqual([
      ["bun", "weekly"],
      ["github-actions", "weekly"],
    ])
    expect(updates[0]!.directories).toEqual(["/", "/docs"])
  })
})
