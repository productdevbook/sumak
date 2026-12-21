import { TransactionClosedError, ConnectionClosedError } from "../errors.ts"
import { AbortError, isAbortError } from "./types.ts"
import type { Driver, DriverCallOptions, Row } from "./types.ts"

/** A first-in, first-out async mutex; a waiter whose signal fires leaves the queue. */
export class FifoLock {
  #held = false
  readonly #waiters: (() => void)[] = []

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new AbortError())
    if (!this.#held) {
      this.#held = true
      return Promise.resolve(this.#releaser())
    }
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener("abort", onAbort)
        resolve(this.#releaser())
      }
      const onAbort = (): void => {
        const i = this.#waiters.indexOf(grant)
        if (i >= 0) this.#waiters.splice(i, 1)
        reject(new AbortError())
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      this.#waiters.push(grant)
    })
  }

  #releaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.#waiters.shift()
      if (next) next()
      else this.#held = false
    }
  }
}

const locks = new WeakMap<Driver, FifoLock>()

/** The lock every instance built on a `connection: "single"` driver shares. */
export function lockFor(driver: Driver): FifoLock {
  let lock = locks.get(driver)
  if (!lock) {
    lock = new FifoLock()
    locks.set(driver, lock)
  }
  return lock
}

/** Run `task` holding the driver's lock when the driver is single-connection. */
export async function withDriverLock<T>(
  driver: Driver,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  if (driver.connection !== "single") return task()
  const release = await lockFor(driver).acquire(signal)
  try {
    return await task()
  } finally {
    release()
  }
}

const gated = new WeakMap<Driver, Driver>()

/**
 * The driver an instance outside any scope sends its statements through: on a single-connection
 * driver every call waits for the lock a transaction or a pinned scope holds.
 */
export function gatedDriver(driver: Driver): Driver {
  if (driver.connection !== "single") return driver
  const cached = gated.get(driver)
  if (cached) return cached
  const lock = lockFor(driver)
  const held = async <T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> => {
    const release = await lock.acquire(signal)
    try {
      return await task()
    } finally {
      release()
    }
  }
  const stream = driver.stream?.bind(driver)
  const g: Driver = {
    connection: "single",
    query: (sql, params, options) =>
      held(options?.signal, () => driver.query(sql, params, options)),
    execute: (sql, params, options) =>
      held(options?.signal, () => driver.execute(sql, params, options)),
    ...(stream
      ? {
          async *stream(sql: string, params: readonly unknown[], options?: DriverCallOptions) {
            const release = await lock.acquire(options?.signal)
            try {
              yield* stream(sql, params, options)
            } finally {
              release()
            }
          },
        }
      : {}),
  }
  gated.set(driver, g)
  return g
}

const NEVER = new Promise<void>(() => {})

export type ScopeKind = "transaction" | "savepoint" | "pin"

/** The transaction a scope belongs to, as query events name it. */
export interface TxRun {
  /** The id of its BEGIN event. */
  readonly id: number
  readonly attempt: number
}

/**
 * One transaction, savepoint or pinned connection. Statements through its `facade` run one at a
 * time in call order on `driver`, the connection the scope is bound to; once the scope ends or
 * is aborted they are refused.
 */
export class Scope {
  readonly kind: ScopeKind
  readonly depth: number
  readonly driver: Driver
  readonly parent: Scope | undefined
  readonly tx: TxRun | undefined
  readonly facade: Driver
  /** Settles when this scope's signal or an enclosing scope's signal fires. */
  readonly aborted: Promise<void>
  failed: { error: unknown } | undefined
  readonly #signal: AbortSignal | undefined
  readonly #turn = new FifoLock()
  readonly #cursors = new Set<AsyncIterator<Row>>()
  #closed = false
  #abortedFlag = false
  #detach: (() => void) | undefined

  constructor(
    kind: ScopeKind,
    depth: number,
    driver: Driver,
    parent?: Scope,
    signal?: AbortSignal,
    tx?: TxRun,
  ) {
    this.kind = kind
    this.depth = depth
    this.driver = driver
    this.parent = parent
    this.tx = tx ?? parent?.tx
    this.#signal = signal
    let own: Promise<void> | undefined
    if (signal) {
      own = new Promise<void>((resolve) => {
        const onAbort = (): void => {
          this.#abortedFlag = true
          resolve()
        }
        if (signal.aborted) onAbort()
        else {
          signal.addEventListener("abort", onAbort, { once: true })
          this.#detach = () => signal.removeEventListener("abort", onAbort)
        }
      })
    }
    this.aborted =
      own && parent ? Promise.race([own, parent.aborted]) : (own ?? parent?.aborted ?? NEVER)
    this.facade = {
      connection: "single",
      query: (sql, params, options) => this.#send(options, (o) => driver.query(sql, params, o)),
      execute: (sql, params, options) => this.#send(options, (o) => driver.execute(sql, params, o)),
      stream: (sql, params, options) => this.#stream(sql, params, options),
    }
  }

  isAborted(): boolean {
    return this.#abortedFlag || (this.parent?.isAborted() ?? false)
  }

  /** Throws when the scope can no longer reach its connection. */
  check(): void {
    if (this.isAborted()) throw new AbortError()
    if (this.#closed) {
      throw this.kind === "pin" ? new ConnectionClosedError() : new TransactionClosedError()
    }
  }

  close(): void {
    this.#closed = true
    this.#detach?.()
    this.#detach = undefined
  }

  /** Marks the transaction that encloses this scope as failed: it rolls back whatever its callback returns. */
  markFailed(error: unknown): void {
    if (this.kind === "transaction") this.failed ??= { error }
    else this.parent?.markFailed(error)
  }

  /** Run `fn` holding this scope's statement queue, as a savepoint or a nested scope does. */
  async hold<T>(fn: () => Promise<T>): Promise<T> {
    this.check()
    const release = await this.#turn.acquire()
    try {
      this.check()
      return await fn()
    } finally {
      release()
    }
  }

  /**
   * Ends the scope after every statement queued before this call has settled, closing the streams
   * left open. Calls `settled` and returns true, or returns false when the scope was aborted.
   */
  async end(settled?: () => void): Promise<boolean> {
    const release = await this.#turn.acquire()
    for (const cursor of this.#cursors) {
      try {
        await cursor.return?.()
      } catch {
        // The scope ends whether or not its cursor closes cleanly.
      }
    }
    const live = !this.isAborted()
    if (live) settled?.()
    this.close()
    release()
    return live
  }

  #chainSignals(): AbortSignal[] {
    const inherited = this.parent ? this.parent.#chainSignals() : []
    return this.#signal ? [this.#signal, ...inherited] : inherited
  }

  #signals(own: AbortSignal | undefined): AbortSignal[] {
    const chain = this.#chainSignals().filter((s) => s !== own)
    return own ? [own, ...chain] : chain
  }

  #options(options: DriverCallOptions | undefined): {
    options: DriverCallOptions | undefined
    dispose: () => void
  } {
    const signals = this.#signals(options?.signal)
    if (signals.length === 0 || (signals.length === 1 && signals[0] === options?.signal)) {
      return { options, dispose: () => {} }
    }
    if (signals.length === 1)
      return { options: { ...options, signal: signals[0]! }, dispose: () => {} }
    const controller = new AbortController()
    const fire = (): void => controller.abort()
    for (const s of signals) {
      if (s.aborted) controller.abort()
      else s.addEventListener("abort", fire, { once: true })
    }
    return {
      options: { ...options, signal: controller.signal },
      dispose: () => {
        for (const s of signals) s.removeEventListener("abort", fire)
      },
    }
  }

  async #send<T>(
    options: DriverCallOptions | undefined,
    call: (options: DriverCallOptions | undefined) => Promise<T>,
  ): Promise<T> {
    this.check()
    const merged = this.#options(options)
    try {
      return await this.#inTurn(options?.signal, () => call(merged.options))
    } finally {
      merged.dispose()
    }
  }

  async #inTurn<T>(own: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
    const release = await this.#turn.acquire(own)
    try {
      this.check()
      return await call()
    } catch (err) {
      // A statement given up on after it was sent may or may not have run.
      if (this.kind !== "pin" && own?.aborted && isAbortError(err)) this.failed ??= { error: err }
      throw err
    } finally {
      release()
    }
  }

  // The queue is held for each read, not for the whole stream: a statement sent from inside the
  // `for await` would otherwise wait for the loop that is waiting for it.
  async *#stream(
    sql: string,
    params: readonly unknown[],
    options: DriverCallOptions | undefined,
  ): AsyncIterable<Row> {
    if (!this.driver.stream) {
      for (const row of await this.facade.query(sql, params, options)) {
        this.check()
        yield row
      }
      return
    }
    this.check()
    const merged = this.#options(options)
    const cursor = this.driver.stream(sql, params, merged.options)[Symbol.asyncIterator]()
    this.#cursors.add(cursor)
    let done = false
    try {
      while (true) {
        const next = await this.#inTurn(options?.signal, () => cursor.next())
        if (next.done) {
          done = true
          return
        }
        yield next.value
      }
    } finally {
      this.#cursors.delete(cursor)
      merged.dispose()
      if (!done) await cursor.return?.()
    }
  }
}

/**
 * Run a scope's callback and close the scope. When an enclosing signal fires, rejects with
 * `AbortError` once the statements in flight have settled; otherwise waits for the statements the
 * callback did not await, calls `settled`, and settles as the callback did, or with the failure
 * marked on the scope.
 */
export async function runScoped<T>(
  scope: Scope,
  fn: () => Promise<T>,
  settled?: () => void,
): Promise<T> {
  const outcome = await Promise.race([
    (async () => fn())().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    ),
    scope.aborted.then(() => undefined),
  ])
  const live = await scope.end(settled)
  if (!live || !outcome) throw new AbortError()
  if ("error" in outcome) throw outcome.error
  if (scope.failed) throw scope.failed.error
  return outcome.value
}

/**
 * Reject with `AbortError` as soon as `signal` fires, while `run` cleans up behind it. `run`
 * calls `settled` once the outcome is decided; from then on the signal is ignored.
 */
export function untilSettled<T>(
  signal: AbortSignal | undefined,
  run: (settled: () => void) => Promise<T>,
): Promise<T> {
  if (!signal) return run(() => {})
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new AbortError())
    const settled = (): void => signal.removeEventListener("abort", onAbort)
    signal.addEventListener("abort", onAbort, { once: true })
    run(settled).then(resolve, reject).finally(settled)
  })
}
