import { DbError, QueryTimeoutError, SumakError } from "../errors.ts"
import type { RunContext } from "./execute.ts"
import { readNativeError } from "./native-error.ts"
import { AbortError, abortError } from "./types.ts"
import type { Driver } from "./types.ts"

/** `sumak({ errors })`: what a `DbError` and a `ValidationError` carry. */
export interface ErrorOptions {
  /**
   * Puts the bound values on `DbError.params` and the refused one on `ValidationError.value`.
   * They can hold secrets. Default: false
   */
  readonly params?: boolean
  /** `false` rejects with the client's own error instead of a `DbError`. Default: true */
  readonly wrapDriverErrors?: boolean
  /**
   * Adds the caller's stack to a `DbError`. The stack of a statement is taken when it fails, so one
   * that succeeds costs nothing. The frame of a function that returns the promise without `await` is
   * missing, and on Bun the frames above it too: write `return await`. Default: true
   */
  readonly callSite?: boolean
}

export interface FailedCall {
  readonly driver: Driver
  readonly context: RunContext | undefined
  readonly sql: string
  readonly params: readonly unknown[]
  /** The signal the driver was given. */
  readonly signal?: AbortSignal | undefined
  /** Fires `signal` when its deadline has passed; asked when the database says it gave up. */
  readonly check?: (() => void) | undefined
}

/** What a rejected driver call rejects with: an abort, a timeout, or a `DbError` around `error`. */
export function wrapDriverError(error: unknown, call: FailedCall): unknown {
  const own = error instanceof SumakError
  if (own && !(error instanceof AbortError) && !(error instanceof DbError)) return error
  const native =
    error instanceof DbError ? error : own ? undefined : readNativeError(call.driver, error)
  if (native?.kind === "timeout" || native?.kind === "cancelled") call.check?.()
  if (call.signal?.aborted) {
    const reason = abortError(call.signal)
    if (!(reason instanceof QueryTimeoutError) || native === undefined) return reason
    const cause = error instanceof DbError ? error.cause : error
    return new QueryTimeoutError({ ...reasonOf(reason), cause })
  }
  if (own || native === undefined || call.context?.errors?.wrapDriverErrors === false) return error
  const { kind, nativeCode, constraint, table, columns } = native
  return new DbError({
    kind,
    nativeCode,
    constraint,
    table,
    columns:
      table === undefined || columns === undefined
        ? columns
        : (call.context?.columnKeys?.(table, columns) ?? columns),
    dialect: call.driver.capabilities.dialect,
    sql: call.sql,
    params: call.context?.errors?.params === true ? call.params : undefined,
    cause: error,
  })
}

const reasonOf = ({ timeoutMs, scope, label }: QueryTimeoutError) => ({ timeoutMs, scope, label })

export interface CallSite {
  readonly stack?: string
}

/** The stack of the caller of `callee`; V8 formats it only when it is read. */
export function callSite(context: RunContext | undefined, callee: Function): CallSite | undefined {
  if (context?.errors?.callSite === false || context?.errors?.wrapDriverErrors === false) {
    return undefined
  }
  const { captureStackTrace } = Error as {
    captureStackTrace?: (target: object, above: Function) => void
  }
  if (captureStackTrace === undefined) return new Error()
  const site: CallSite = {}
  captureStackTrace(site, callee)
  return site
}

const sited = new WeakSet<DbError>()

/** Appends the caller's frames to a `DbError`, once. */
export function atCaller(error: unknown, site: CallSite | undefined): unknown {
  if (!(error instanceof DbError) || site?.stack === undefined || sited.has(error)) return error
  sited.add(error)
  const first = site.stack.search(/^\s+at /m)
  error.stack = `${error.stack}\n    at caller\n${first < 0 ? site.stack : site.stack.slice(first)}`
  return error
}
