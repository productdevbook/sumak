import type { ParsedFile } from "./parse.ts"
import { SqlFileProblem } from "./problem.ts"
import type { Span } from "./problem.ts"
import type { Token } from "./tokenize.ts"

/** The last part of a dotted name, without quotes, in small letters. */
function bare(name: string): string {
  const last = name.trim().split(/\s/)[0]!.split(".").at(-1)!
  return (last === "" ? name : last).replaceAll(/^["`[]|["`\]]$/g, "").toLowerCase()
}

/**
 * A problem of a database that names what is wrong and not where: at the first token among
 * `tokens` with one of the names, else at the first of them.
 */
export function problemNaming(
  message: string,
  names: readonly string[],
  file: ParsedFile,
  tokens: readonly Token[] = file.tokens,
): SqlFileProblem {
  for (const name of names) {
    const token = tokens.find((t) => t.value.toLowerCase() === bare(name))
    if (token !== undefined) return new SqlFileProblem(message, token)
  }
  return new SqlFileProblem(message, tokens[0] ?? file.tokens[0]!)
}

/** An engine that reports no parameter types needs a header line for each one. */
export function requireDeclared(
  file: ParsedFile,
  declared: ReadonlyMap<string, unknown>,
  engine: string,
): void {
  for (const { name, occurrences } of file.params) {
    if (declared.has(name)) continue
    throw new SqlFileProblem(
      `${engine} does not tell the type of :${name}; declare it: -- @param ${name} type`,
      occurrences[0]!,
    )
  }
}

/** Line and column of a place, both from 1. */
export function lineAndColumn(text: string, { start }: Pick<Span, "start">): [number, number] {
  const before = text.slice(0, start).split("\n")
  return [before.length, before.at(-1)!.length + 1]
}

/** `path:line:column: message`, as compilers write it. */
export function located(problem: SqlFileProblem, path: string, text: string): string {
  return `${path}:${lineAndColumn(text, problem.span).join(":")}: ${problem.message}`
}
