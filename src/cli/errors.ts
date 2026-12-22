import { DbError, SumakError } from "../errors.ts"
import type { SumakErrorCode } from "../errors.ts"
import { MigrationStepError } from "../migrate/runner.ts"

export type CliErrorCode = Extract<SumakErrorCode, `SUMAK_CLI_${string}`>

/**
 * Thrown for user-facing CLI failures: a wrong command line, a config that cannot be loaded, a
 * command that is refused. The CLI prints its message and exits 1.
 */
export class CliError extends SumakError {
  readonly code: CliErrorCode
  constructor(code: CliErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "CliError"
    this.code = code
  }
}

/** The codes whose message quotes a value out of a row: a duplicate key or a failed conversion. */
const QUOTES_VALUE: Partial<Record<DbError["dialect"], RegExp>> = {
  pg: /^22/,
  mysql: /^(?:1062|1292|1300|1366|1367|1411|1525|1526|1586|1690|1761|1762)$/,
  mssql: /^(?:220|232|244|245|248|1505|2601|2627|2628)$/,
}

function quotesValue(error: DbError): boolean {
  return QUOTES_VALUE[error.dialect]?.test(String(error.nativeCode)) === true
}

/**
 * What a terminal shows of an error: under a failed step, and for a `DbError`, what the client said.
 * A CI log keeps this output, so a message that can quote a row is left out.
 */
export function errorText(error: unknown): string {
  if (error instanceof MigrationStepError) {
    return `${error.message}\n  ${errorText(error.cause).replaceAll("\n", "\n  ")}`
  }
  if (!(error instanceof DbError)) return error instanceof Error ? error.message : String(error)
  if (quotesValue(error)) {
    return `${error.message}; the message of the database can hold a value of a row and is left out`
  }
  const client = error.cause instanceof Error ? messageOf(error.cause) : ""
  return client === "" ? error.message : client
}

/** A refused connection is an `AggregateError` without a message of its own. */
function messageOf(error: Error): string {
  if (error.message !== "" || !(error instanceof AggregateError)) return error.message
  const [first] = error.errors as unknown[]
  return first instanceof Error ? first.message : ""
}

/** The lines the CLI ends with: what a user can act on, or the name of what was not expected. */
export function failureText(error: unknown, verbose: boolean): string {
  if (verbose) return `${errorText(error)}\n${stackText(error)}`
  if (error instanceof SumakError) return errorText(error)
  const name = error instanceof Error ? error.name : typeof error
  const [line] = (error instanceof Error ? messageOf(error) : String(error)).split("\n")
  return `${name}: ${line}\nrun with --verbose for the stack`
}

/** The stack of the error and of each cause, without a message that can quote a row. */
function stackText(error: unknown): string {
  const seen = new Set<unknown>()
  const parts: string[] = []
  let hidden = false
  let e = error
  while (e !== undefined && !seen.has(e)) {
    seen.add(e)
    if (!(e instanceof Error)) {
      parts.push(hidden ? "a value that is left out" : String(e))
      break
    }
    parts.push(hidden ? `${e.name}${framesOf(e)}` : (e.stack ?? `${e.name}: ${e.message}`))
    hidden ||= e instanceof DbError && quotesValue(e)
    e = e.cause
  }
  return parts.join("\ncaused by: ")
}

const framesOf = (error: Error): string =>
  (error.stack ?? "")
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .map((line) => `\n${line}`)
    .join("")
