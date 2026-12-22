import type { CliIo } from "./io.ts"
import { withoutSecrets } from "./secrets.ts"

/** The one way a command prints: stdout has what was asked for, stderr everything else. */
export interface Output {
  data(text: string): void
  /** One line of progress. */
  note(line: string): void
  warning(message: string): void
  error(message: string): void
}

const RED = 31
const YELLOW = 33

export function createOutput(io: CliIo): Output {
  const colour = io.isTTY && (io.env.NO_COLOR ?? "") === ""
  const prefix = (word: string, code: number): string =>
    colour ? `\u001B[${code}m${word}:\u001B[39m` : `${word}:`
  const line = (text: string): void => {
    io.stderr.write(`${withoutSecrets(text)}\n`)
  }
  return {
    data: (text) => {
      io.stdout.write(text)
    },
    note: line,
    warning: (message) => line(`${prefix("warning", YELLOW)} ${message}`),
    error: (message) => line(`${prefix("error", RED)} ${message}`),
  }
}
