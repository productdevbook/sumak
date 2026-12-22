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
