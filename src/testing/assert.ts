import { now } from "../driver/limit.ts"

const show = (value: unknown): string => {
  if (value instanceof Error) return `${value.name}: ${value.message}`
  const text = JSON.stringify(value, (_, inner: unknown) =>
    typeof inner === "bigint" ? `${inner}n` : inner,
  )
  return text ?? String(value)
}

const failure = (message: string, cause?: unknown): Error =>
  new Error(message, cause === undefined ? undefined : { cause })

/** What a callback or a source of a case throws, to come back as the same object. */
export const thrownValue = (): Error => failure("thrown by the contract")

/** Whether two values are equal by content; bytes compare as bytes, whatever their class. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
  }
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return (
      a instanceof Uint8Array &&
      b instanceof Uint8Array &&
      a.length === b.length &&
      a.every((byte, i) => byte === b[i])
    )
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key]))
  )
}

export function check(ok: boolean, message: string, cause?: unknown): asserts ok {
  if (!ok) throw failure(message, cause)
}

export function equal(actual: unknown, expected: unknown, what: string): void {
  check(same(actual, expected), `${what}: expected ${show(expected)}, got ${show(actual)}`)
}

export function isA<T>(
  error: unknown,
  type: new (...args: never[]) => T,
  what: string,
): asserts error is T {
  check(error instanceof type, `${what}: expected ${type.name}, got ${show(error)}`, error)
}

/** What `run` rejects with; fails when it resolves. */
export async function rejection(run: () => Promise<unknown>, what: string): Promise<unknown> {
  let value: unknown
  try {
    value = await run()
  } catch (error) {
    return error
  }
  throw failure(`${what}: expected a rejection, got ${show(value)}`)
}

/** Settles as `task` does, or fails after `ms`. */
export async function within<T>(ms: number, task: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(failure(`${what}: no answer after ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([task, late])
  } finally {
    clearTimeout(timer)
  }
}

/** Runs `task` and says how many milliseconds it took. */
export async function timed<T>(task: () => Promise<T>): Promise<{ value: T; took: number }> {
  const start = now()
  const value = await task()
  return { value, took: now() - start }
}
