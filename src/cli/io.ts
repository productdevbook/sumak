import { createInterface } from "node:readline"

/**
 * What `runCli()` reads and writes. The default is the process; a test or a program that embeds the
 * CLI passes its own.
 *
 * ```ts
 * import { runCli } from "sumak/cli"
 * import type { CliIo } from "sumak/cli"
 *
 * let sql = ""
 * const io: CliIo = {
 *   stdout: { write: (chunk) => (sql += chunk) },
 *   stderr: { write: () => true },
 *   isTTY: false,
 *   env: {},
 *   cwd: "/app",
 *   prompt: async () => "",
 * }
 * const code = await runCli(["migrate", "plan"], io)
 * ```
 */
export interface CliIo {
  readonly stdout: { write(chunk: string): unknown }
  readonly stderr: { write(chunk: string): unknown }
  /** Whether stdin and stderr are both terminals. Only then a command asks, or uses colour. */
  readonly isTTY: boolean
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string
  /** Asks one line on stderr. The end of the input is `""`. */
  prompt(question: string): Promise<string>
}

export function processIo(): CliIo {
  return {
    stdout: { write: (chunk) => process.stdout.write(chunk) },
    stderr: { write: (chunk) => process.stderr.write(chunk) },
    isTTY: process.stdin.isTTY === true && process.stderr.isTTY === true,
    env: process.env,
    cwd: process.cwd(),
    prompt: (question) =>
      new Promise((resolve) => {
        const lines = createInterface({ input: process.stdin, output: process.stderr })
        lines.once("close", () => resolve(""))
        lines.question(question, (answer) => {
          resolve(answer)
          lines.close()
        })
      }),
  }
}
