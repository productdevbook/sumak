import type { Lease } from "../driver/lease.ts"
import type { Row } from "../driver/types.ts"
import { abortError, withSignal } from "../driver/types.ts"
import type { MssqlRequest } from "./mssql.ts"

/** Sends `request` in the package's stream mode, pausing it while the consumer is behind. */
export async function* readRequest(args: {
  request: MssqlRequest
  sql: string
  batchSize: number
  signal: AbortSignal | undefined
  on: Lease | undefined
}): AsyncGenerator<Row> {
  const { request, sql, batchSize, signal, on } = args
  let buffer: Row[] = []
  let paused = false
  let dropping = false
  let over = false
  let failed: { error: unknown } | undefined
  let wake: (() => void) | undefined
  request.stream = true
  request.on?.("row", (row: Row) => {
    if (dropping) return
    buffer.push(row)
    if (!paused && buffer.length >= batchSize) {
      paused = true
      request.pause?.()
    }
    wake?.()
  })
  request.on?.("error", (error: unknown) => {
    failed = { error }
  })
  const sent = request.query(sql)
  on?.track(sent, sql)
  const settled = sent.then(
    () => {
      over = true
      wake?.()
    },
    (error: unknown) => {
      failed ??= { error }
      over = true
      wake?.()
    },
  )

  const resume = (): void => {
    if (!paused) return
    paused = false
    request.resume?.()
  }
  try {
    while (true) {
      if (buffer.length === 0 && !over) {
        const more = new Promise<void>((resolve) => {
          wake = resolve
        })
        resume()
        await withSignal(signal, more)
        wake = undefined
      }
      const rows = buffer
      buffer = []
      for (const row of rows) {
        yield row
        if (signal?.aborted) throw abortError(signal)
      }
      if (over && buffer.length === 0) {
        if (failed) throw failed.error
        return
      }
    }
  } finally {
    if (!over) {
      dropping = true
      buffer = []
      request.cancel?.()
      resume()
      if (!signal?.aborted) await settled
    }
  }
}
