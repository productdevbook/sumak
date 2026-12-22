import { existsSync, readdirSync, readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

const examples = readdirSync("examples", { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

/** The scripts a README tells the reader to run and package.json does not have. */
function missingScripts(readme: string, scripts: Readonly<Record<string, string>>): string[] {
  const shown = [...readme.matchAll(/\b(?:bun|npm|pnpm|yarn) run ([\w:-]+)/g)].map((m) => m[1]!)
  return [...new Set(shown)].filter((name) => !(name in scripts))
}

describe("missingScripts", () => {
  it("names each command without a script once", () => {
    const readme = "bun run dev\nbun run migrate:plan\nbun run seed # and npm run seed"
    expect(missingScripts(readme, { dev: "", "migrate:plan": "" })).toEqual(["seed"])
  })
})

describe.each(examples)("examples/%s", (name) => {
  const { scripts, dependencies, engines } = JSON.parse(
    readFileSync(`examples/${name}/package.json`, "utf8"),
  ) as Record<"scripts" | "dependencies" | "engines", Record<string, string>>

  it("has a typecheck script and depends on sumak", () => {
    expect(scripts).toHaveProperty("typecheck")
    expect(dependencies).toHaveProperty("sumak")
    expect(engines.node).toBe(">=24")
  })

  it("shows only run commands its package.json has", () => {
    expect(missingScripts(readFileSync(`examples/${name}/README.md`, "utf8"), scripts)).toEqual([])
  })

  it("is linked from the README of the examples", () => {
    expect(readFileSync("examples/README.md", "utf8")).toContain(`(./${name})`)
  })
})

describe("CI", () => {
  interface Job {
    needs?: string
    services?: Record<string, { image: string }>
    strategy?: { matrix: Record<string, string[]> }
    steps: {
      uses?: string
      run?: string
      with?: Record<string, string>
      "working-directory"?: string
    }[]
  }
  const { jobs } = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
    jobs: Record<string, Job>
  }

  it("runs every example from the packed tarball next to a PostgreSQL server", () => {
    const job = jobs.examples!
    expect(job.needs).toBe("pack")
    expect(job.strategy!.matrix.example!.toSorted()).toEqual(examples.toSorted())
    expect(job.services!.postgres!.image).toMatch(/^postgres:/)
    const command = job.steps.at(-1)!.run!
    expect(command).toBe('node scripts/examples/run.mjs "$EXAMPLE" sumak-*.tgz')
    expect(existsSync("scripts/examples/run.mjs")).toBe(true)
  })

  it("checks the links of every Markdown page and of the built site", () => {
    const [markdown, site, ...more] = jobs.docs!.steps.filter((s) =>
      s.uses?.startsWith("lycheeverse/lychee-action@"),
    )
    expect(more).toEqual([])
    for (const input of ["'*.md'", "'docs/*.md'", "'examples/**/*.md'", "--include-fragments"])
      expect(markdown!.with!.args).toContain(input)
    for (const input of ["'site/**/*.html'", "--root-dir", "--include-fragments"])
      expect(site!.with!.args).toContain(input)
  })

  it("builds the site from its own lockfile before it checks it", () => {
    const steps = jobs.docs!.steps
    const at = [
      ["docs", "bun install --frozen-lockfile"],
      ["docs", "bun run build"],
      [undefined, "node scripts/docs-site.ts"],
    ].map(([directory, command]) =>
      steps.findIndex((s) => s["working-directory"] === directory && s.run?.startsWith(command!)),
    )
    expect(at[0]).toBeGreaterThan(-1)
    expect(at).toEqual(at.toSorted((a, b) => a - b))
    const links = steps.findIndex((s) => s.uses?.startsWith("lycheeverse/lychee-action@"))
    expect(links).toBeGreaterThan(at[2]!)
  })
})
