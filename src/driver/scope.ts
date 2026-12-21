import { TransactionClosedError, ConnectionClosedError, InvalidQueryError } from "../errors.ts"
import type { QueryTimeoutError } from "../errors.ts"
import { ScopeCallbacks } from "./callbacks.ts"
import { checkFirst } from "./capabilities.ts"
import { assertOpen } from "./close.ts"
import type { RunContext } from "./execute.ts"
import type { Limit } from "./limit.ts"
import { endsTransaction } from "./native-error.ts"
import { AbortError, abortError } from "./types.ts"
import type { Driver, DriverCallOptions, Row } from "./types.ts"
import { wrapDriverError } from "./wrap-error.ts"

/** A first-in, first-out async mutex; a waiter whose signal fires leaves the queue. */
export class FifoLock {
  #held = false
  readonly #waiters: (() => void)[] = []

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError(signal))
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
        reject(abortError(signal!))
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
    assertOpen(driver)
    return await task()
  } finally {
    release()
  }
}

/** What a driver says about itself, for the object that stands in for it on one connection. */
function declared(
  driver: Driver,
): Pick<Driver, "connection" | "capabilities" | "name" | "errorInfo"> {
  return {
    connection: "single",
    capabilities: driver.capabilities,
    ...(driver.name === undefined ? {} : { name: driver.name }),
    ...(driver.errorInfo ? { errorInfo: driver.errorInfo.bind(driver) } : {}),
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
      assertOpen(driver)
      return await task()
    } finally {
      release()
    }
  }
  const stream = driver.stream?.bind(driver)
  const batch = driver.batch?.bind(driver)
  const copy = driver.copy?.bind(driver)
  const whole: Pick<Driver, "batch" | "copy"> = {}
  if (batch) whole.batch = (list, options) => held(options?.signal, () => batch(list, options))
  if (copy) {
    whole.copy = (sql, chunks, options) => held(options?.signal, () => copy(sql, chunks, options))
  }
  const g: Driver = {
    ...declared(driver),
    query: (sql, params, options) =>
      held(options?.signal, () => driver.query(sql, params, options)),
    execute: (sql, params, options) =>
      held(options?.signal, () => driver.execute(sql, params, options)),
    ...(stream
      ? {
          async *stream(sql: string, params: readonly unknown[], options?: DriverCallOptions) {
            const release = await lock.acquire(options?.signal)
            try {
              assertOpen(driver)
              yield* stream(sql, params, options)
            } finally {
              release()
            }
          },
        }
      : {}),
    ...whole,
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

interface CallSignals {
  /** The statement's own signal. */
  readonly own?: AbortSignal | undefined
  /** What the driver was given: the statement's, the scope's and the enclosing scopes' as one. */
  readonly sent?: AbortSignal | undefined
}

interface ScopeInit {
  readonly kind: ScopeKind
  readonly depth: number
  /** The connection the scope is bound to. */
  readonly driver: Driver
  /** The driver the connection came from; it declares what the connection can do. */
  readonly root: Driver
  readonly context: RunContext | undefined
  readonly parent?: Scope | undefined
  readonly limit?: Limit | undefined
  readonly tx?: TxRun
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
  readonly root: Driver
  readonly parent: Scope | undefined
  readonly tx: TxRun | undefined
  readonly callbacks = new ScopeCallbacks()
  readonly facade: Driver
  /** The connection for sumak's own savepoint statements, sent while the queue is held. */
  readonly direct: Driver
  /** Settles when this scope's signal or an enclosing scope's signal fires. */
  readonly aborted: Promise<void>
  failed: { error: unknown } | undefined
  readonly #context: RunContext | undefined
  readonly #limit: Limit | undefined
  readonly #turn = new FifoLock()
  readonly #cursors = new Set<AsyncIterator<Row>>()
  /** Counts the open streams of the connection, which nested scopes share. */
  readonly #streams: { open: number }
  #ended: { error: unknown } | undefined
  #closed = false
  #abortedFlag = false
  #detach: (() => void) | undefined

  constructor(init: ScopeInit) {
    const { kind, depth, driver, root, parent, limit } = init
    this.kind = kind
    this.depth = depth
    this.driver = driver
    this.root = root
    this.parent = parent
    this.tx = init.tx ?? parent?.tx
    this.#context = init.context
    this.#limit = limit
    this.#streams = parent ? parent.#streams : { open: 0 }
    const signal = limit?.signal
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
    const says = declared(root)
    const streams: Pick<Driver, "stream"> = driver.stream
      ? { stream: (sql, params, options) => this.#stream(sql, params, options) }
      : {}
    const { copy } = driver
    const loads: Pick<Driver, "copy"> = copy
      ? {
          copy: (sql, chunks, options) =>
            this.#send(sql, [], options, (o) => copy.call(driver, sql, chunks, o)),
        }
      : {}
    this.facade = {
      ...says,
      query: (sql, params, options) =>
        this.#send(sql, params, options, (o) => driver.query(sql, params, o)),
      execute: (sql, params, options) =>
        this.#send(sql, params, options, (o) => driver.execute(sql, params, o)),
      ...streams,
      ...loads,
    }
    checkFirst(this.facade, () => this.check())
    this.direct = {
      ...says,
      query: (sql, params) => this.#guard(sql, params, {}, () => driver.query(sql, params)),
      execute: (sql, params) => this.#guard(sql, params, {}, () => driver.execute(sql, params)),
    }
  }

  isAborted(): boolean {
    return this.#abortedFlag || (this.parent?.isAborted() ?? false)
  }

  /** Why the scope was aborted: the caller's signal, or the time limit of the transaction. */
  abortError(): AbortError | QueryTimeoutError {
    const signal = this.#chainSignals().find((s) => s.aborted)
    return signal ? abortError(signal) : new AbortError()
  }

  /** The failure after which the server may have ended the transaction this scope is in. */
  get ended(): { error: unknown } | undefined {
    return this.kind === "transaction" ? this.#ended : this.parent?.ended
  }

  /** Throws when the scope can no longer reach its connection. */
  check(): void {
    if (this.isAborted()) throw this.abortError()
    if (this.#closed) {
      throw this.kind === "pin" ? new ConnectionClosedError() : new TransactionClosedError()
    }
    assertOpen(this.root)
    if (this.ended) throw this.ended.error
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

  #markEnded(error: unknown): void {
    if (this.kind === "transaction") this.#ended ??= { error }
    else if (this.parent) this.parent.#markEnded(error)
  }

  readonly #checkLimits = (): void => {
    this.#limit?.check()
    if (this.parent) this.parent.#checkLimits()
  }

  /** Refuses a statement the connection could not run before the stream open on it ends. */
  #assertNotStreaming(): void {
    if (this.#streams.open === 0 || this.root.capabilities.stream !== "exclusive") return
    throw new InvalidQueryError(
      "a stream is open on this connection; finish or break out of it first",
    )
  }

  #forget(cursor: AsyncIterator<Row>): void {
    if (this.#cursors.delete(cursor)) this.#streams.open--
  }

  /** Run `fn` holding this scope's statement queue, as a savepoint or a nested scope does. */
  async hold<T>(fn: () => Promise<T>): Promise<T> {
    this.check()
    this.#assertNotStreaming()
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
      this.#forget(cursor)
    }
    this.#limit?.check()
    const live = !this.isAborted()
    if (live) settled?.()
    this.close()
    release()
    return live
  }

  #chainSignals(): AbortSignal[] {
    const inherited = this.parent ? this.parent.#chainSignals() : []
    const own = this.#limit?.signal
    return own ? [own, ...inherited] : inherited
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
    const fire = (): void => controller.abort(signals.find((s) => s.aborted)?.reason)
    for (const s of signals) {
      if (s.aborted) fire()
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
    sql: string,
    params: readonly unknown[],
    options: DriverCallOptions | undefined,
    call: (options: DriverCallOptions | undefined) => Promise<T>,
  ): Promise<T> {
    this.check()
    this.#assertNotStreaming()
    const merged = this.#options(options)
    const signals = { own: options?.signal, sent: merged.options?.signal }
    try {
      return await this.#inTurn(sql, params, signals, () => call(merged.options))
    } finally {
      merged.dispose()
    }
  }

  async #inTurn<T>(
    sql: string,
    params: readonly unknown[],
    signals: CallSignals,
    call: () => Promise<T>,
  ): Promise<T> {
    const release = await this.#turn.acquire(signals.own)
    try {
      this.check()
      return await this.#guard(sql, params, signals, call)
    } finally {
      release()
    }
  }

  /** Makes a call on the connection and records what its failure means for the transaction. */
  async #guard<T>(
    sql: string,
    params: readonly unknown[],
    signals: CallSignals,
    call: () => Promise<T>,
  ): Promise<T> {
    try {
      return await call()
    } catch (cause) {
      const error = wrapDriverError(cause, {
        driver: this.root,
        context: this.#context,
        sql,
        params,
        signal: signals.sent,
        check: this.#checkLimits,
      })
      // A statement given up on after it was sent may or may not have run.
      if (this.kind !== "pin" && signals.own?.aborted) this.failed ??= { error }
      if (endsTransaction(this.root, cause)) this.#markEnded(error)
      throw error
    }
  }

  // The queue is held for each read, not for the whole stream: a statement sent from inside the
  // `for await` would otherwise wait for the loop that is waiting for it.
  async *#stream(
    sql: string,
    params: readonly unknown[],
    options: DriverCallOptions | undefined,
  ): AsyncIterable<Row> {
    this.check()
    this.#assertNotStreaming()
    const merged = this.#options(options)
    const signals = { own: options?.signal, sent: merged.options?.signal }
    const cursor = this.driver.stream!(sql, params, merged.options)[Symbol.asyncIterator]()
    this.#cursors.add(cursor)
    this.#streams.open++
    let done = false
    try {
      while (true) {
        const next = await this.#inTurn(sql, params, signals, () => cursor.next())
        if (next.done) {
          done = true
          return
        }
        yield next.value
      }
    } finally {
      merged.dispose()
      try {
        if (!done) await cursor.return?.()
      } finally {
        this.#forget(cursor)
      }
    }
  }
}

/**
 * Run a scope's callback and close the scope. When an enclosing signal fires, rejects with
 * `AbortError` once the statements in flight have settled; otherwise waits for the statements the
 * callback did not await, calls `settled`, and settles as the callback did, or with the failure
 * marked on the scope. A failure that ended the transaction wins over what the callback did with it.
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
  if (!live || !outcome) throw scope.abortError()
  if (scope.ended) throw scope.ended.error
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
    const onAbort = (): void => reject(abortError(signal))
    const settled = (): void => signal.removeEventListener("abort", onAbort)
    signal.addEventListener("abort", onAbort, { once: true })
    run(settled).then(resolve, reject).finally(settled)
  })
}
