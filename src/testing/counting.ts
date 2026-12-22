import type { Driver } from "../driver/types.ts"

/** `driver` with every call that reaches it counted, also on the connections it hands out. */
export interface CountedDriver {
  readonly driver: Driver
  /** How many calls the driver has received. */
  readonly calls: () => number
}

export function countCalls(root: Driver): CountedDriver {
  let calls = 0
  const wrap = (driver: Driver): Driver => {
    const { stream, transaction, pin, batch, copy, listen, errorInfo, close } = driver
    const out: Driver = {
      capabilities: driver.capabilities,
      ...(driver.name === undefined ? {} : { name: driver.name }),
      ...(driver.connection === undefined ? {} : { connection: driver.connection }),
      query(sql, params, options) {
        calls++
        return driver.query(sql, params, options)
      },
      execute(sql, params, options) {
        calls++
        return driver.execute(sql, params, options)
      },
    }
    if (stream) {
      out.stream = (sql, params, options) => {
        calls++
        return stream.call(driver, sql, params, options)
      }
    }
    if (transaction) {
      out.transaction = (fn, options) => {
        calls++
        return transaction.call(driver, (tx) => fn(wrap(tx)), options) as ReturnType<typeof fn>
      }
    }
    if (pin) {
      out.pin = (fn, options) => {
        calls++
        return pin.call(driver, (conn) => fn(wrap(conn)), options) as ReturnType<typeof fn>
      }
    }
    if (batch) {
      out.batch = (statements, options) => {
        calls++
        return batch.call(driver, statements, options)
      }
    }
    if (copy) {
      out.copy = (sql, chunks, options) => {
        calls++
        return copy.call(driver, sql, chunks, options)
      }
    }
    if (listen) {
      out.listen = (channel, options) => {
        calls++
        return listen.call(driver, channel, options)
      }
    }
    if (errorInfo) out.errorInfo = (error) => errorInfo.call(driver, error)
    if (close) out.close = () => close.call(driver)
    return out
  }
  return { driver: wrap(root), calls: () => calls }
}
