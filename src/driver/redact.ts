import type { Engine } from "../dialect/types.ts"
import { DbError, SumakError } from "../errors.ts"

/**
 * How sumak prints parameter values. `"redact"` prints the type of each value, `"show"` the value,
 * and a function what it returns; `index` is the position in `event.params`, from 0. A parameter of
 * a `.sensitive()` column prints `<redacted>` under all three.
 *
 * ```ts
 * import { debugLogger } from "sumak"
 * import type { ParamFormat } from "sumak"
 *
 * const lengths: ParamFormat = (value) => (typeof value === "string" ? value.length : "?")
 * debugLogger({ params: lengths })
 * ```
 */
export type ParamFormat = "redact" | "show" | ((value: unknown, index: number) => unknown)

/**
 * An error without the values a database puts in its messages. For an error of sumak it has the
 * `code` and the message; for any other error only the `name`.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import type { SafeError } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const report = (error: SafeError) => console.warn(error.code ?? error.name)
 * sumak({
 *   dialect: pgDialect(),
 *   schema,
 *   log: (event) => {
 *     if (event.phase === "error") report(event.error)
 *   },
 * })
 * ```
 */
export interface SafeError {
  readonly name: string
  readonly code?: string
  readonly message?: string
}

const MAX_SHOWN = 200
const REDACTED = "<redacted>"

function cut(text: string): string {
  return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text
}

function kindOf(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (value instanceof Date) return "date"
  if (value instanceof Uint8Array) return "bytes"
  return typeof value
}

function shown(value: unknown): string {
  switch (kindOf(value)) {
    case "string":
      // Cut before quoting too, so a very long value is not escaped in full.
      return cut(JSON.stringify((value as string).slice(0, MAX_SHOWN + 1)))
    case "bigint":
      return `${value as bigint}n`
    case "date": {
      const date = value as Date
      return Number.isNaN(date.getTime()) ? "<date>" : date.toISOString()
    }
    case "bytes":
      return `<bytes ${(value as Uint8Array).byteLength}>`
    case "array": {
      const parts: string[] = []
      let length = 0
      for (const item of value as readonly unknown[]) {
        const part = shown(item)
        parts.push(part)
        length += part.length
        if (length > MAX_SHOWN) break
      }
      return cut(`[${parts.join(", ")}]`)
    }
    case "null":
    case "boolean":
    case "number":
    case "undefined":
      return String(value)
    case "object":
      return cut(JSON.stringify(value))
    default:
      return `<${typeof value}>`
  }
}

function formatParam(value: unknown, index: number, format: ParamFormat): string {
  try {
    if (format === "redact") return `<${kindOf(value)}>`
    return shown(format === "show" ? value : format(value, index))
  } catch {
    return REDACTED
  }
}

/** Each parameter as text; a position in `sensitive` is hidden whatever `format` says. */
export function formatParams(
  params: readonly unknown[],
  sensitive: readonly number[],
  format: ParamFormat,
): string[] {
  const hidden = new Set(sensitive)
  return params.map((value, i) => (hidden.has(i) ? REDACTED : formatParam(value, i, format)))
}

/** `$1=… $2=…`, numbered by position on every dialect. */
export function numberedParams(printed: readonly string[]): string {
  return printed.map((text, i) => `$${i + 1}=${text}`).join(" ")
}

export function safeError(error: unknown, showMessage = false): SafeError {
  if (error instanceof SumakError) {
    // The message of a ValidationError is what the user's validator returned.
    return error.code === "SUMAK_VALIDATION_FAILED" && !showMessage
      ? { name: error.name, code: error.code }
      : { name: error.name, code: error.code, message: error.message }
  }
  if (!(error instanceof Error)) {
    return showMessage ? { name: "Error", message: String(error) } : { name: "Error" }
  }
  const name = String(error.name) || "Error"
  return showMessage ? { name, message: error.message } : { name }
}

export function safeErrorText(error: SafeError): string {
  const head = error.code ?? error.name
  return error.message === undefined ? head : `${head}: ${error.message}`
}

const CODE = /^\w{1,64}$/

/**
 * The code the database gave a failed statement: a SQLSTATE, a MySQL, MariaDB or SQL Server error
 * number, a SQLite result code name. `undefined` when the error carries none.
 */
export function nativeCodeOf(engine: Engine, error: unknown): string | undefined {
  if (error instanceof DbError) {
    return error.nativeCode === undefined ? undefined : String(error.nativeCode)
  }
  if (error instanceof SumakError || error === null || typeof error !== "object") return undefined
  const { errno, number, code } = error as { errno?: unknown; number?: unknown; code?: unknown }
  const own = engine === "mysql" || engine === "mariadb" ? errno : engine === "mssql" && number
  if (typeof own === "number" && own > 0) return String(own)
  return typeof code === "string" && CODE.test(code) ? code : undefined
}
