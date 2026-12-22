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

/** Whether `file` has a test with this title that is not skipped for good. */
export function hasTest(file: string, title: string): boolean {
  const literal = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const call = new RegExp(`(\\.skip|\\.todo)?\\(\\s*(["'\`])${literal}\\2\\s*,`)
  const found = call.exec(readFileSync(file, "utf8"))
  return found !== null && found[1] === undefined
}
