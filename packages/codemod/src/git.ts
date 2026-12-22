import { spawnSync } from "node:child_process"
import { resolve, sep } from "node:path"

/** What git prints; undefined without git or outside a repository. */
function git(directory: string, ...args: readonly string[]): string | undefined {
  const { status, stdout } = spawnSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
  })
  return status === 0 ? stdout : undefined
}

/** The top of each repository these directories are in. */
function repositories(directories: readonly string[]): Set<string> {
  const tops = new Set<string>()
  for (const directory of directories) {
    const up = git(directory, "rev-parse", "--show-cdup")
    if (up !== undefined) tops.add(resolve(directory, up.trim()))
  }
  return tops
}

/** Whether git ignores a file; one it tracks is never ignored. */
export function isIgnored(directories: readonly string[]): (path: string) => boolean {
  const files = new Set<string>()
  const folders: string[] = []
  for (const top of repositories(directories)) {
    const listed = git(
      top,
      "ls-files",
      "-z",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
    )
    for (const name of listed?.split("\0") ?? []) {
      if (name.endsWith("/")) folders.push(resolve(top, name) + sep)
      else if (name !== "") files.add(resolve(top, name))
    }
  }
  return (path) => files.has(path) || folders.some((folder) => path.startsWith(folder))
}

/** Whether a repository has changes, untracked files included, that no commit holds. */
export function isDirty(directories: readonly string[]): boolean {
  for (const top of repositories(directories))
    if (git(top, "status", "--porcelain") !== "") return true
  return false
}
