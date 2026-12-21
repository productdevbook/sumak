import type { Lease } from "../driver/lease.ts"
import type { Row } from "../driver/types.ts"
import { abortError, withSignal } from "../driver/types.ts"

/** The part of a `pg-cursor` cursor the adapter uses. */
export interface PgCursor {
  read(maxRows: number): Promise<Record<string, unknown>[]>
  close(): Promise<void>
}

/**
 * The class `pg-cursor` exports: `import Cursor from "pg-cursor"`.
 *
 * ```ts
 * import Cursor from "pg-cursor"
 * import { Pool } from "pg"
 * import { pgDriver } from "sumak/drivers/pg"
 *
 * const driver = pgDriver(new Pool(), { cursor: Cursor })
 * ```
 */
export type PgCursorConstructor = new (text: string, values?: any[], config?: any) => PgCursor

const ignore = (): void => {}

/** Reads `cursor` one batch at a time, the next only when the last one is consumed. */
export async function* readCursor(args: {
  cursor: PgCursor
  sql: string
  batchSize: number
  signal: AbortSignal | undefined
  on: Lease
  /** Asks the server to stop a read that is in flight. */
  stop: (sent: Promise<unknown>) => void
}): AsyncGenerator<Row> {
  const { cursor, sql, batchSize, signal, on, stop } = args
  let open = true
  const close = async (): Promise<void> => {
    try {
      await cursor.close()
    } catch {
      on.discard()
    }
  }
  try {
    while (true) {
      const sent = cursor.read(batchSize)
      on.track(sent, sql)
      let rows: Row[]
      try {
        rows = await withSignal(signal, sent, () => stop(sent))
      } catch (error) {
        // A cursor whose read failed is over, and its close() would never settle.
        open = false
        if (signal?.aborted) on.track(sent.then(close, ignore), "")
        throw error
      }
      for (const row of rows) {
        yield row
        if (signal?.aborted) throw abortError(signal)
      }
      if (rows.length < batchSize) {
        open = false
        return
      }
    }
  } finally {
    if (open) {
      const closing = close()
      on.track(closing, "")
      if (!signal?.aborted) await closing
    }
  }
}
