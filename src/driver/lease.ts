import { unsetsSetting } from "./settings.ts"

/** Bookkeeping for one connection: a pooled one while it is checked out, a single one for good. */
export interface Lease {
  /** Register a statement as sent on the connection. */
  track(sent: Promise<unknown>, sql: string): void
  /**
   * Stop `sent` through `stop`, on another connection. `live` says whether it still runs: a cancel
   * that comes late would hit the next statement. A failure of `stop` changes nothing.
   */
  cancel(sent: Promise<unknown>, stop: (live: () => boolean) => Promise<unknown>): void
  /** While a cancel is under way: settles when it and the statements in flight have. */
  cancelling(): Promise<void> | undefined
  /** Waits until every tracked statement has settled on the client, also the ones a signal gave up on. */
  settled(): Promise<void>
  /** Never hand this connection back to the pool. */
  discard(): void
  /** Waits for the statements in flight; true when the connection must be destroyed. */
  finish(): Promise<boolean>
}

const TRANSACTION_END = /^(?:COMMIT|ROLLBACK)(?: TRANSACTION)?$/

/**
 * A connection is destroyed instead of released when its COMMIT or ROLLBACK failed, when a setting
 * of its transaction could not be unset, when a statement on it was cancelled, or when one was in
 * flight as `signal` fired: a late cancel or reply must not reach its next user.
 */
export function lease(signal?: AbortSignal): Lease {
  const pending = new Set<Promise<unknown>>()
  let cancels = 0
  let destroy = false
  const onAbort = (): void => {
    if (pending.size > 0) destroy = true
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  const settled = async (): Promise<void> => {
    while (pending.size > 0) await Promise.allSettled(pending)
  }
  return {
    track(sent, sql) {
      pending.add(sent)
      sent.then(
        () => pending.delete(sent),
        () => {
          pending.delete(sent)
          if (TRANSACTION_END.test(sql) || unsetsSetting(sql)) destroy = true
        },
      )
    },
    cancel(sent, stop) {
      const live = (): boolean => pending.has(sent)
      if (!live()) return
      destroy = true
      cancels++
      const task = (async () => {
        try {
          await stop(live)
        } catch {
          // The caller has its rejection already; the statement then ends by itself.
        } finally {
          cancels--
          pending.delete(task)
        }
      })()
      pending.add(task)
    },
    cancelling: () => (cancels > 0 ? settled() : undefined),
    settled,
    discard() {
      destroy = true
    },
    async finish() {
      await settled()
      signal?.removeEventListener("abort", onAbort)
      return destroy
    },
  }
}
