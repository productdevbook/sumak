import { InvalidConfigError } from "../errors.ts"

interface Glob {
  readonly pattern: string
  readonly negated: boolean
  readonly regex: RegExp
}

/** Answers the pattern that decides a name: the last one that matches it, unless that is a `!` one. */
export type GlobList = (name: string) => string | undefined

/**
 * Compiles a list of patterns. `*` is any run of characters and nothing else is special; a leading
 * `!` takes back what an earlier pattern matched. The list is read in order and the last match wins.
 */
export function compileGlobs(patterns: readonly string[], option: string): GlobList {
  if (!Array.isArray(patterns)) {
    throw new InvalidConfigError(`${option}: takes a list of patterns`, option)
  }
  const globs = patterns.map((pattern): Glob => {
    if (typeof pattern !== "string" || pattern === "" || pattern === "!") {
      throw new InvalidConfigError(`${option}: a pattern is a non-empty string`, option)
    }
    const negated = pattern.startsWith("!")
    const body = (negated ? pattern.slice(1) : pattern)
      .split(/\*+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")
    return { pattern, negated, regex: new RegExp(`^${body}$`, "s") }
  })
  return (name) => {
    const last = globs.findLast((g) => g.regex.test(name))
    return last === undefined || last.negated ? undefined : last.pattern
  }
}
