import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { posix } from "node:path"

const file = "AGENTS.md"
const start = "<!-- tree:start -->"
const end = "<!-- tree:end -->"
const width = 100

function tracked(...paths: string[]): string[] {
  const out = spawnSync("git", ["ls-files", ...paths], { encoding: "utf8" })
  return out.stdout.split("\n").filter((line) => line !== "")
}

export function tree(files: readonly string[]): string {
  const byDirectory = new Map<string, string[]>()
  for (const path of files) {
    const dir = posix.dirname(path)
    byDirectory.set(dir, [...(byDirectory.get(dir) ?? []), posix.basename(path)])
  }
  const lines: string[] = []
  for (const dir of [...byDirectory.keys()].sort()) {
    lines.push(`${dir}/`)
    let line = "  "
    for (const name of byDirectory.get(dir)!.sort()) {
      if (line.length > 2 && line.length + name.length + 1 > width) {
        lines.push(line)
        line = "  "
      }
      line += line.length > 2 ? ` ${name}` : name
    }
    lines.push(line)
  }
  return lines.join("\n")
}

function block(files: readonly string[]): string {
  return `${start}\n\n\`\`\`\n${tree(files)}\n\`\`\`\n\n${end}`
}

function replaceBlock(text: string, files: readonly string[]): string {
  const from = text.indexOf(start)
  const to = text.indexOf(end)
  if (from < 0 || to < from) throw new Error(`${file}: the ${start} ... ${end} markers are missing`)
  return text.slice(0, from) + block(files) + text.slice(to + end.length)
}

function missingPaths(text: string, all: readonly string[]): string[] {
  const outside = text.slice(0, text.indexOf(start)) + text.slice(text.indexOf(end) + end.length)
  const missing: string[] = []
  for (const match of outside.matchAll(/`((?:src|test|scripts|bench|examples|api)\/[^`\s]*)`/g)) {
    const path = match[1]!
    if (/[*{}<>…]/.test(path)) continue
    const exact = path.replace(/\/$/, "")
    if (!all.some((f) => f === exact || f.startsWith(exact + "/"))) missing.push(path)
  }
  return [...new Set(missing)]
}

function main(): void {
  const check = process.argv.includes("--check")
  const files = tracked("src")
  const text = readFileSync(file, "utf8")
  const next = replaceBlock(text, files)
  if (!check) {
    if (next !== text) writeFileSync(file, next)
    return
  }
  const problems: string[] = []
  if (next !== text) problems.push(`${file}: the file tree is stale; run bun run agents:tree`)
  for (const path of missingPaths(text, tracked()))
    problems.push(`${file}: \`${path}\` does not exist`)
  if (problems.length > 0) {
    console.error(problems.join("\n"))
    process.exit(1)
  }
  console.log(`${file}: the file tree matches git ls-files src and every named path exists`)
}

main()
