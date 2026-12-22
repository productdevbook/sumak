import { readdirSync, readFileSync } from "node:fs"

/** README, MIGRATION and every page of docs/, by path. */
export function documentation(): Map<string, string> {
  const pages = readdirSync("docs").filter((name) => name.endsWith(".md"))
  return new Map(
    ["README.md", "MIGRATION.md", ...pages.map((name) => `docs/${name}`)].map((path) => [
      path,
      readFileSync(path, "utf8"),
    ]),
  )
}

/** Whether the owner has published sumak-codemod: before that, anyone could take its name. */
export const CODEMOD_ON_NPM = false

/** What a user reads: the documentation, the other pages of the root and the examples. */
export function userPages(): Map<string, string> {
  const root = readdirSync(".").filter(
    (name) => name.endsWith(".md") && !["AGENTS.md", "CHANGELOG.md", "CLAUDE.md"].includes(name),
  )
  const examples = readdirSync("examples", { recursive: true, encoding: "utf8" })
    .map((name) => `examples/${name.replaceAll("\\", "/")}`)
    .filter((name) => name.endsWith(".md") && !name.includes("/node_modules/"))
  return new Map([
    ...documentation(),
    ...[...root, ...examples].map((path) => [path, readFileSync(path, "utf8")] as const),
  ])
}

/** Whether `file` has a test with this title that is not skipped for good. */
export function hasTest(file: string, title: string): boolean {
  const literal = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const call = new RegExp(`(\\.skip|\\.todo)?\\(\\s*(["'\`])${literal}\\2\\s*,`)
  const found = call.exec(readFileSync(file, "utf8"))
  return found !== null && found[1] === undefined
}
