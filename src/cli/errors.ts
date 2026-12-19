import { SumakError } from "../errors.ts"
import type { SumakErrorCode } from "../errors.ts"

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
