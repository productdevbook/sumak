import { DbError, InvalidArgumentError, SumakError } from "../errors.ts"
import type { DbErrorKind } from "../errors.ts"
import { echo } from "../utils/quote.ts"
import { isTimeout } from "./limit.ts"
import type { Limit } from "./limit.ts"
import { readNativeError } from "./native-error.ts"
import { abortError } from "./types.ts"
import type { Driver } from "./types.ts"

/**
 * The `retry` option of `db.transaction()`. The callback runs again from its start after a deadlock
 * or a serialization failure, whether a statement or COMMIT raised it; no other error is retried.
 * What the callback does outside the transaction happens on every run, so put it in
 * `trx.afterCommit()`.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import type { RetryOptions } from "sumak"
 * import { pgDriver } from "sumak/drivers/pg"
 * import { pgDialect } from "sumak/pg"
 * import { Pool } from "pg"
 *
 * const db = sumak({ dialect: pgDialect(), driver: pgDriver(new Pool()), schema })
 * const retry: RetryOptions = { attempts: 3, backoffMs: (n) => 20 * 2 ** n }
 * await db.transaction(
 *   (trx) => trx.update("users").set({ active: false }).where(({ users }) => users.id.eq(1)).exec(),
 *   { isolation: "SERIALIZABLE", retry },
 * )
 * ```
 */
export interface RetryOptions {
  /** How often the callback may run in all, the first run included. An integer from 1. */
  readonly attempts: number
  /** The wait in milliseconds after run `n`, from 1, has failed. Default: `20 * 2 ** n` */
  readonly backoffMs?: (n: number) => number
}

export interface RetryPolicy {
  readonly attempts: number
  readonly backoffMs: (n: number) => number
}

export function retryPolicy(options: RetryOptions | undefined): RetryPolicy | undefined {
  if (options === undefined) return undefined
  const { attempts, backoffMs = (n: number) => 20 * 2 ** n } = options
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new InvalidArgumentError(
      `retry.attempts must be an integer from 1, got ${echo(attempts)}.`,
    )
  }
  if (typeof backoffMs !== "function") {
    throw new InvalidArgumentError("retry.backoffMs must be a function.")
  }
  return { attempts, backoffMs }
}

/** The kind of a database failure, wrapped or as the client raised it. */
export function kindOf(driver: Driver, error: unknown): DbErrorKind | undefined {
  if (error instanceof DbError) return error.kind
  return error instanceof SumakError ? undefined : readNativeError(driver, error).kind
}

/** The clock of all runs as one run sees it: a run that is decided does not stop it. */
export function limitOfRun(limit: Limit): Limit {
  const nothing = (): void => {}
  return {
    signal: limit.signal,
    check: () => limit.check(),
    pause: nothing,
    restart: nothing,
    dispose: nothing,
  }
}

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function withAttempts(error: unknown, attempts: number): unknown {
  if (error instanceof Error && Object.isExtensible(error)) {
    ;(error as Error & { attempts?: number }).attempts = attempts
  }
  return error
}

/** Calls `run` with 1, 2, … until it succeeds, fails for good or has no attempt left. */
export async function runWithRetry<T>(
  { attempts, backoffMs }: RetryPolicy,
  signal: AbortSignal | undefined,
  retryable: (error: unknown) => boolean,
  run: (attempt: number) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(attempt)
    } catch (error) {
      if (!retryable(error)) throw error
      if (attempt >= attempts) throw withAttempts(error, attempt)
      const ms = backoffMs(attempt)
      if (!isTimeout(Math.ceil(ms))) {
        throw new InvalidArgumentError(
          `retry.backoffMs(${attempt}) must return a number from 0 to 2147483647, got ${echo(ms)}.`,
          { cause: error },
        )
      }
      await wait(ms, signal)
    }
  }
}
