import { withSignal } from "../driver/types.ts"

/** Waits for a connection; one that arrives after `signal` fired goes straight back. */
export async function lend<T extends { close(): Promise<unknown> }>(
  signal: AbortSignal | undefined,
  opening: Promise<T>,
): Promise<T> {
  try {
    return await withSignal(signal, opening)
  } catch (error) {
    opening.then(
      (lent) => lent.close(),
      () => {},
    )
    throw error
  }
}
