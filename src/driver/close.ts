import { ConnectionClosedError } from "../errors.ts"
import type { Driver } from "./types.ts"

export const CLOSED = "this database has been closed by db.close()"

const closed = new WeakMap<Driver, Promise<void>>()
const holders = new WeakMap<Driver, Set<() => Promise<void>>>()

/**
 * Runs `end` before the driver is closed: a client waits for the connections it has lent. Returns
 * the function that takes `end` back.
 */
export function beforeClose(driver: Driver, end: () => Promise<void>): () => void {
  const ends = holders.get(driver) ?? new Set()
  holders.set(driver, ends.add(end))
  return () => void ends.delete(end)
}

/** Closes the driver once for every instance built on it; a later call gets the same promise. */
export function closeDriver(driver: Driver): Promise<void> {
  let closing = closed.get(driver)
  if (closing === undefined) {
    closing = Promise.resolve()
      .then(() => Promise.all([...(holders.get(driver) ?? [])].map((end) => end())))
      .then(() => driver.close?.())
    closed.set(driver, closing)
  }
  return closing
}

/** Throws once `db.close()` was called on an instance of `driver`. */
export function assertOpen(driver: Driver): void {
  if (closed.has(driver)) throw new ConnectionClosedError(CLOSED)
}
