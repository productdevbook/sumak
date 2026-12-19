/** Bookkeeping for one connection checked out of a pool. */
export interface Lease {
  /** Register a statement as sent on the connection. */
  track(sent: Promise<unknown>, sql: string): void
  /** Waits until every tracked statement has settled on the client, also the ones a signal gave up on. */
  settled(): Promise<void>
  /** Never hand this connection back to the pool. */
  discard(): void
  /** Waits for the statements in flight; true when the connection must be destroyed. */
  finish(): Promise<boolean>
}

const TRANSACTION_END = /^(?:COMMIT|ROLLBACK)(?: TRANSACTION)?$/

/**
 * A connection is destroyed instead of released when its COMMIT or ROLLBACK failed, or when a
 * statement was in flight as `signal` fired: a late cancel or reply must not reach its next user.
 */
export function lease(signal: AbortSignal | undefined): Lease {
  const pending = new Set<Promise<unknown>>()
  let destroy = false
  const onAbort = (): void => {
    if (pending.size > 0) destroy = true
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  const settled = async (): Promise<void> => {
    await Promise.allSettled(pending)
  }
  return {
    track(sent, sql) {
      pending.add(sent)
      sent.then(
        () => pending.delete(sent),
        () => {
          pending.delete(sent)
          if (TRANSACTION_END.test(sql)) destroy = true
        },
      )
    },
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
