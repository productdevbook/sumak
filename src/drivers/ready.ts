import type { Lease } from "../driver/lease.ts"
import { abortError, withSignal } from "../driver/types.ts"

/** Waits until `on`'s connection can take a statement; rejects when `signal` has fired. */
export async function ready(signal: AbortSignal | undefined, on: Lease | undefined): Promise<void> {
  if (signal?.aborted) throw abortError(signal)
  const cancelling = on?.cancelling()
  if (cancelling) {
    await withSignal(signal, cancelling)
    if (signal?.aborted) throw abortError(signal)
  }
}
