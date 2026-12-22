import { formatParams, numberedParams, safeError, safeErrorText } from "./redact.ts"
import type { SafeError } from "./redact.ts"
import type {
  OnQueryListener,
  QueryEndEvent,
  QueryErrorEvent,
  QueryEvent,
  QueryStartEvent,
} from "./types.ts"

type Printed<E> = Omit<E, "params" | "error"> & {
  /** Each parameter as text: `<string>`, `<number>`, …; `<redacted>` for a sensitive one. */
  readonly params: readonly string[]
}

/**
 * What a `log` function receives: a {@link QueryEvent} whose `params` are printed types and whose
 * `error` holds no value the database quoted.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import type { LogEvent } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const slow = (event: LogEvent) => {
 *   if (event.phase === "end" && event.durationMs > 200) console.warn("slow", event.sql)
 * }
 * sumak({ dialect: pgDialect(), schema, log: slow })
 * ```
 */
export type LogEvent =
  | Printed<QueryStartEvent>
  | Printed<QueryEndEvent>
  | (Printed<QueryErrorEvent> & { readonly error: SafeError })

/**
 * The `log` option of `sumak()`: a switch, `"errors"`, or a function that gets every event.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import type { LogOption } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const log: LogOption = "errors"
 * sumak({ dialect: pgDialect(), schema, log })
 * ```
 */
export type LogOption = boolean | "errors" | ((event: LogEvent) => unknown)

function printed(event: QueryEvent): LogEvent {
  const params = formatParams(event.params, event.sensitiveParams, "redact")
  return event.phase === "error"
    ? { ...event, params, error: safeError(event.error) }
    : { ...event, params }
}

function line(event: QueryEndEvent | QueryErrorEvent): string {
  const params = formatParams(event.params, event.sensitiveParams, "redact")
  const parts = [event.sql || `${event.txPhase} callback`]
  if (params.length > 0) parts.push(`-- ${numberedParams(params)}`)
  if (event.target !== undefined) parts.push(`target=${event.target}`)
  parts.push(`(${event.durationMs.toFixed(2)}ms)`)
  if (event.phase === "error") parts.push(`error=${safeErrorText(safeError(event.error))}`)
  return parts.join(" ")
}

export function logListener(option: LogOption | undefined): OnQueryListener | undefined {
  if (option === undefined || option === false) return undefined
  if (typeof option === "function") return (event) => option(printed(event))
  if (option === "errors") {
    return (event) => {
      if (event.phase === "error") console.error(line(event))
    }
  }
  return (event) => {
    if (event.phase !== "start") console.log(line(event))
  }
}
