import { InvalidArgumentError, QueryTimeoutError } from "../errors.ts"
import { echo } from "../utils/quote.ts"

const LONGEST_TIMER = 2147483647

/** Current time in ms with as much precision as the runtime offers. */
export function now(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

export function isTimeout(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= LONGEST_TIMER
}

export function assertTimeout(value: unknown): void {
  if (value === undefined || isTimeout(value)) return
  throw new InvalidArgumentError(
    `timeoutMs must be an integer from 0 to ${LONGEST_TIMER}, got ${echo(value)}.`,
  )
}

/** The clock of one call or transaction. `signal` fires when the time is up or the caller's does. */
export interface Limit {
  readonly signal: AbortSignal | undefined
  /** Fires the signal now when the time is up and the timer has not run yet. */
  check(): void
  /** Stops the clock; `restart` begins the whole time anew. */
  pause(): void
  restart(): void
  dispose(): void
}

const nothing = (): void => {}

export function startLimit(args: {
  signal: AbortSignal | undefined
  timeoutMs: number
  label: string | undefined
  scope: "statement" | "transaction"
}): Limit {
  const { signal: given, timeoutMs, label, scope } = args
  if (timeoutMs === 0) {
    return { signal: given, check: nothing, pause: nothing, restart: nothing, dispose: nothing }
  }
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let deadline = Infinity
  const expire = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(new QueryTimeoutError({ timeoutMs, scope, label }))
    }
  }
  const follow = (): void => controller.abort(given!.reason)
  const pause = (): void => {
    clearTimeout(timer)
    deadline = Infinity
  }
  const restart = (): void => {
    pause()
    deadline = now() + timeoutMs
    timer = setTimeout(expire, timeoutMs)
  }
  if (given?.aborted) follow()
  else given?.addEventListener("abort", follow, { once: true })
  restart()
  return {
    signal: controller.signal,
    check() {
      if (now() >= deadline) expire()
    },
    pause,
    restart,
    dispose() {
      pause()
      given?.removeEventListener("abort", follow)
    },
  }
}
