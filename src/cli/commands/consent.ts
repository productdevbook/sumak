import type { Context } from "../context.ts"
import { CliError } from "../errors.ts"

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`

/**
 * Ask whether statements that lose data may run; returns when they may. Only a terminal is asked,
 * and only `y` or `yes` agrees.
 */
export async function requireConsent(
  { io }: Pick<Context, "io">,
  { statements, destructive }: { readonly statements: number; readonly destructive: number },
): Promise<void> {
  if (!io.isTTY) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `${plural(destructive, "destructive statement")}; pass --yes to apply ${destructive === 1 ? "it" : "them"} without a terminal`,
    )
  }
  const question = `Apply ${plural(statements, "statement")} (${destructive} destructive)? [y/N] `
  if (saysYes(await io.prompt(question))) return
  throw new CliError("SUMAK_CLI_REFUSED", "nothing was applied")
}

export const saysYes = (answer: string): boolean => /^y(?:es)?$/i.test(answer.trim())
