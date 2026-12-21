import type { OnQueryErrorHandler, QueryEvent } from "./types.ts"

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

/**
 * Runs the listeners of one root instance and reports what they throw or reject with. Instances
 * made from the root share it, so a listener reaches the console once.
 */
export class ListenerGuard {
  readonly #onError: OnQueryErrorHandler | undefined
  readonly #reported = new WeakSet<object>()

  constructor(onError?: OnQueryErrorHandler) {
    this.#onError = onError
  }

  run(listener: object, event: QueryEvent | undefined, call: () => unknown): void {
    try {
      const result = call()
      if (isThenable(result)) {
        Promise.resolve(result).then(undefined, (error) => this.#report(listener, error, event))
      }
    } catch (error) {
      this.#report(listener, error, event)
    }
  }

  #report(listener: object, error: unknown, event: QueryEvent | undefined): void {
    const handler = this.#onError
    if (handler === undefined) {
      this.#once(listener, "sumak onQuery listener threw", error)
      return
    }
    const failed = (cause: unknown): void => this.#once(handler, "sumak onQueryError threw", cause)
    try {
      const result: unknown = handler(error, event)
      if (isThenable(result)) Promise.resolve(result).then(undefined, failed)
    } catch (cause) {
      failed(cause)
    }
  }

  #once(key: object, text: string, error: unknown): void {
    if (this.#reported.has(key)) return
    this.#reported.add(key)
    console.error(text, error)
  }
}
