import { DbError, SumakError } from "../errors.ts"
import type { SumakErrorCode } from "../errors.ts"
import { MigrationStepError } from "../migrate/runner.ts"

export type CliErrorCode = Extract<SumakErrorCode, `SUMAK_CLI_${string}`>

/**
 * Thrown for user-facing CLI failures — a bad config, a missing file,
 * a driver that refused to connect. The CLI catches `CliError` and
 * prints only the message; any other throw gets a full stack trace
 * so genuine bugs still surface.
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
  mysql: /^(?:1062|1292|1366|1367|1411|1525|1586|1690|1761|1762)$/,
  mssql: /^(?:244|245|248|1505|2601|2627|2628)$/,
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
  const client = error.cause instanceof Error ? error.cause.message : ""
  return client === "" ? error.message : client
}
