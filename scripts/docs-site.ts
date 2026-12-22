import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { sidebar } from "../docs/.vitepress/sidebar.ts"

const HOST = String.raw`(?:https?:)?//[^"'\s)]+`
const LOADS: Readonly<Record<string, readonly RegExp[]>> = {
  html: [
    new RegExp(`<(?!a\\b)\\w+\\b[^>]*\\s(?:src|srcset|poster|data)=["']?(${HOST})`, "g"),
    new RegExp(`<link\\b(?![^>]*\\brel="canonical")[^>]*\\shref=["']?(${HOST})`, "g"),
    new RegExp(String.raw`url\(["']?(${HOST})`, "g"),
  ],
  css: [
    new RegExp(String.raw`url\(["']?(${HOST})`, "g"),
    new RegExp(String.raw`@import\s+["'](${HOST})`, "g"),
  ],
  js: [new RegExp(String.raw`(?:fetch|importScripts|sendBeacon|import)\(["'\x60](${HOST})`, "g")],
}

/** What a file of the built site loads from another host; a link to follow is not a load. */
export function foreignLoads(extension: string, text: string): string[] {
  return (LOADS[extension] ?? []).flatMap((load) => [...text.matchAll(load)].map((m) => m[1]!))
}

export function siteProblems(dir: string): string[] {
  const problems = sidebar
    .flatMap((group) => group.items)
    .map(({ link }) => `${link === "/" ? "/index" : link}.html`)
    .filter((page) => !existsSync(join(dir, page)))
    .map((page) => `${page} is in the sidebar and was not built`)
  for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const extension = file.slice(file.lastIndexOf(".") + 1)
    if (!(extension in LOADS)) continue
    for (const url of foreignLoads(extension, readFileSync(join(dir, file), "utf8")))
      problems.push(`${file} loads ${url}`)
  }
  return problems
}

if (process.argv[1]?.endsWith("docs-site.ts")) {
  const problems = siteProblems(process.argv[2] ?? "docs/.vitepress/dist")
  if (problems.length > 0) {
    console.error(problems.join("\n"))
    process.exit(1)
  }
  console.log("the site has every page and loads nothing from another host")
}
