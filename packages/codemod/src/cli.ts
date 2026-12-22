import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

import { isCode } from "./ast.ts"
import { codemod } from "./codemod.ts"
import { isDirty, isIgnored } from "./git.ts"
import { linkTo } from "./headings.ts"

const HELP = `Rewrites a project from sumak 0.3 to 1.0.

Usage:
  sumak-codemod 1.0 [paths] [--dry-run] [--allow-dirty]

Reads every .ts, .tsx, .mts, .cts, .js, .jsx, .mjs and .cjs file and every package.json under the
paths (default: the working directory). Give it the whole project at once: a schema and the queries
that use it are changed together. What it cannot change for certain it prints with the file, the line
and the heading of MIGRATION.md. It leaves node_modules, build output and what git ignores alone, and
rewrites nothing while the git tree has uncommitted changes.

Options:
  --dry-run       write nothing; line numbers are those of the files as they are
  --allow-dirty   rewrite files although the git tree has uncommitted changes
  --help          print this help
`

const SKIPPED = new Set(["node_modules", "dist", "build", "coverage", "out"])
/** Files that can hold code this codemod does not read. */
const NOT_READ = /\.(?:astro|svelte|vue)$/

export interface Output {
  readonly out: (line: string) => void
  readonly error: (line: string) => void
}

/** Runs the command and gives back its exit code: 1 when a file or an argument could not be read. */
export function main(args: readonly string[], cwd: string, { out, error }: Output): number {
  const flags = args.filter((arg) => arg.startsWith("-"))
  const [version, ...paths] = args.filter((arg) => !arg.startsWith("-"))
  if (flags.includes("--help")) {
    out(HELP)
    return 0
  }
  const unknown = flags.find((flag) => flag !== "--dry-run" && flag !== "--allow-dirty")
  if (unknown !== undefined) return refuse(`unknown option ${unknown}`, error)
  if (version !== "1.0")
    return refuse(
      version === undefined ? "name the version to go to" : `there is no codemod for "${version}"`,
      error,
    )
  const missing = paths.find((path) => !existsSync(resolve(cwd, path)))
  if (missing !== undefined) return refuse(`${missing} does not exist`, error)

  const dryRun = flags.includes("--dry-run")
  const roots = (paths.length > 0 ? paths : ["."]).map((path) => resolve(cwd, path))
  const ignored = isIgnored(roots.map(directoryOf))
  const found = new Set(
    roots.flatMap(filesAt).filter((path) => !/[\\/]node_modules[\\/]/.test(path) && !ignored(path)),
  )
  const sources = new Map<string, string>()
  const unread: string[] = []
  for (const path of found) {
    const name = nameFrom(cwd, path)
    const text = readFileSync(path, "utf8")
    if (!NOT_READ.test(path)) sources.set(name, text)
    else if (/["']sumak(?:\/[\w/-]+)?["']/.test(text)) unread.push(name)
  }

  const { changed, notes, failures } = codemod(sources, { lines: dryRun ? "original" : "current" })
  if (!dryRun && changed.size > 0 && !flags.includes("--allow-dirty"))
    if (isDirty(roots.map(directoryOf)))
      return refuse(
        "the git tree has uncommitted changes: commit them first, or pass --allow-dirty",
        error,
      )
  for (const [name, text] of changed) {
    if (!dryRun) writeFileSync(resolve(cwd, name), text)
    out(`${dryRun ? "would rewrite" : "rewrote"} ${name}`)
  }
  out(`${changed.size} of ${sources.size} files ${dryRun ? "would change" : "changed"}`)
  if (notes.length > 0) {
    out(`\n${notes.length} to change by hand:`)
    for (const { path, line, message, heading } of notes)
      out(`${path}:${line} ${message}\n  ${linkTo(heading)}`)
  }
  for (const name of unread)
    error(`${name}: not read: it imports sumak, and the codemod reads only script files`)
  for (const { path, message } of failures) error(`${path}: not read: ${message}`)
  if (!dryRun && changed.size > 0)
    out("\nNow install sumak 1.0, run your formatter and tsc, and read MIGRATION.md from 0.3 up.")
  return failures.length > 0 ? 1 : 0
}

const directoryOf = (path: string): string => (statSync(path).isFile() ? dirname(path) : path)

function refuse(message: string, error: Output["error"]): number {
  error(`error: ${message}\nusage: sumak-codemod 1.0 [paths] [--dry-run] [--allow-dirty]`)
  return 1
}

/** Relative to the working directory where that is shorter to read, with `/` on every system. */
function nameFrom(cwd: string, path: string): string {
  const name = relative(cwd, path)
  return (isAbsolute(name) ? path : name).split(sep).join("/")
}

const isRead = (path: string): boolean =>
  isCode(path) || NOT_READ.test(path) || /(?:^|[\\/])package\.json$/.test(path)

function filesAt(path: string): string[] {
  if (statSync(path).isFile()) return isRead(path) ? [path] : []
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory())
      return SKIPPED.has(entry.name) || entry.name.startsWith(".")
        ? []
        : filesAt(join(path, entry.name))
    return entry.isFile() && isRead(entry.name) ? [join(path, entry.name)] : []
  })
}
