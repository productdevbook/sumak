import { ConnectionClosedError } from "../errors.ts"
import type { Driver } from "./types.ts"

const closed = new WeakMap<Driver, Promise<void>>()

/** Closes the driver once for every instance built on it; a later call gets the same promise. */
export function closeDriver(driver: Driver): Promise<void> {
  let closing = closed.get(driver)
  if (closing === undefined) {
    closing = Promise.resolve().then(() => driver.close?.())
    closed.set(driver, closing)
  }
  return closing
}

/** Throws once `db.close()` was called on an instance of `driver`. */
export function assertOpen(driver: Driver): void {
  if (closed.has(driver)) {
    throw new ConnectionClosedError("this database has been closed by db.close()")
  }
}
