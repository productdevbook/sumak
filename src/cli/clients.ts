import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { InternalError } from "../errors.ts"
import { INIT_DRIVERS } from "./init-files.ts"

type Ranges = Readonly<Record<string, string>>

/** The command that installs a version of a client sumak supports, by `peerDependencies`. */
export const installText = (name: string, ranges: Ranges): string =>
  `npm install ${withRange(name, ranges)}`

export const withRange = (name: string, ranges: Ranges): string =>
  Object.hasOwn(ranges, name) ? `"${name}@${ranges[name]}"` : name

/** The npm package of the client an adapter takes; undefined when the runtime brings it. */
export function clientOf(driverName: string | undefined): string | undefined {
  return Object.values(INIT_DRIVERS)
    .flatMap((drivers) => Object.values(drivers))
    .find(({ factory }) => factory === driverName)?.packages[0]
}

/** The version of a package an import from `cwd` finds. */
export async function installedVersion(cwd: string, name: string): Promise<string | undefined> {
  for (let dir = cwd; ; dir = dirname(dir)) {
    try {
      const text = await readFile(join(dir, "node_modules", name, "package.json"), "utf8")
      return (JSON.parse(text) as { version?: string }).version
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(String((error as { code?: unknown }).code))) throw error
    }
    if (dirname(dir) === dir) return undefined
  }
}

type Version = readonly [major: number, minor: number, patch: number]

const versionOf = (text: string): Version => {
  const [major = 0, minor = 0, patch = 0] = text.split(/[-+]/)[0]!.split(".").map(Number)
  return [major, minor, patch]
}

const compare = (a: Version, b: Version): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/** Whether `version` is in a range made of the forms `peerDependencies` has: `^`, `>=` and `<`. */
export function inRange(version: string, range: string): boolean {
  const have = versionOf(version)
  return range.split(" ").every((part) => {
    const [, sign, text] = /^(\^|>=|<)(\d+(?:\.\d+){0,2})$/.exec(part) ?? []
    if (text === undefined) throw new InternalError(`cannot read the version range "${range}"`)
    const limit = versionOf(text)
    if (sign === "<") return compare(have, limit) < 0
    if (compare(have, limit) < 0) return false
    if (sign === ">=") return true
    const [major, minor, patch] = limit
    const next: Version =
      major > 0 ? [major + 1, 0, 0] : minor > 0 ? [0, minor + 1, 0] : [0, 0, patch + 1]
    return compare(have, next) < 0
  })
}

/** What the commands can do with a driver that has no transaction. */
export function withoutTransactions(driverName: string | undefined): string {
  const offline = "migrate generate, check, hash and squash open no database and work"
  return driverName === "d1Driver"
    ? `D1 has no transactions and its binding exists only in a Worker: ${offline}; apply each file with wrangler d1 execute <database> --remote --file <file>`
    : `this driver has no transactions: ${offline}, and so does introspect; the other migrate commands need migrate.driver in the config, a driver with transactions such as pgDriver`
}
