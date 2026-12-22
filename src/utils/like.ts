import { InvalidArgumentError } from "../errors.ts"
import { quote } from "./quote.ts"

/** Checks the one-character escape of a LIKE pattern. */
export function assertLikeEscape(escape: string): void {
  if (Array.from(escape).length !== 1) {
    throw new InvalidArgumentError(`A LIKE escape is exactly one character, got ${quote(escape)}.`)
  }
  if (escape === "\0") {
    throw new InvalidArgumentError("A LIKE escape cannot be a NUL character.")
  }
  if (escape === "%" || escape === "_" || escape === "[") {
    throw new InvalidArgumentError(
      `A LIKE escape cannot be the wildcard ${JSON.stringify(escape)}.`,
    )
  }
}

/**
 * Puts `escape` in front of `%`, `_`, `[` and `escape` itself, so user text matches literally in a
 * pattern given to `like(pattern, { escape })`. SQL Server reads `[` as a wildcard; on the other
 * databases the escaped bracket matches the same character.
 *
 * @example
 * ```ts
 * import { escapeLike } from "sumak"
 *
 * escapeLike("50%_off") // "50\\%\\_off"
 * escapeLike("a_b", "!") // "a!_b"
 * ```
 */
export function escapeLike(text: string, escape: string = "\\"): string {
  assertLikeEscape(escape)
  let out = ""
  for (const ch of text)
    out += ch === "%" || ch === "_" || ch === "[" || ch === escape ? escape + ch : ch
  return out
}
